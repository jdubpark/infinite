import { NOOP_TRACER, type ConformanceTracer } from "./conformance/trace.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { automaticMergeReviewReason } from "./delivery-review.js";
import { canonicalJson } from "./evidence/crypto.js";
import { pathsOverlap } from "./evidence/entry-reads.js";
import { goalRelayDecision, relayObservation, type RelayCycle, type RelayMetric } from "./goal-relay.js";
import { followsRelayParent, mergedCalibrationLineage, reviewedStart } from "./goal-relay-calibration.js";
import { relayObjectiveVersion } from "./goal-relay-objective.js";
import { optimizationRelaySchema, relayProfileDigest, relayProfileFields, type OptimizationRelay, type RelayProfile } from "./goal-relay-policy.js";
import { isReviewed, unresolvedOperation } from "./goal-standing.js";
import type { GoalCycle, ProductGoal } from "./goal-types.js";
import type { GoalHolder } from "./objective-goals.js";
import { commandDigest } from "./objective-input.js";
import { definitionDigest, passSubjects, receiptsFor, type Subject } from "./objective-receipts.js";
import { readStoredRecord } from "./objective-record.js";
import type { ObjectiveRecord } from "./objective-types.js";
import { pinDigest, pinReason } from "./pin-result.js";
import { isOwnedPath } from "./schema-primitives.js";
import { taskRisk, type FeatureMap } from "./task-features.js";
import { reviewedHead } from "./team-register.js";
import type { TeamCheckReceipt, TeamCommand, TeamDelivery, TeamRun, TeamTask } from "./team-types.js";
import type { Stored } from "./teams.js";

export type RelayCapabilities = {
  isolatedCheckout: boolean; isolatedProvider: boolean; isolatedDelivery?: boolean; completeHistory: boolean; independentReview: boolean;
  authorityIntact: boolean; separableContext: boolean; pendingPermission: boolean; repair: boolean; experiment: boolean;
};
export type RelayEvidenceInput = {
  policy: OptimizationRelay; goal: ProductGoal; objective: unknown;
  requestId: string; cycle: number; parentRunId?: string; baseCommit?: string; used: boolean;
  configured: readonly TeamCommand[]; setup?: TeamCommand; features?: FeatureMap; delivery?: TeamDelivery;
  lookup(teamId: string): Stored | undefined;
  calibrationOwner(goalId: string): GoalHolder | undefined;
  permissionHistory(records: readonly Stored[]): boolean;
  exploratory?(run: TeamRun, task: TeamTask): boolean | undefined;
  capabilities: RelayCapabilities;
  tracer?: ConformanceTracer;
};
export type RelayReason = ReturnType<typeof goalRelayDecision> | "approval-unavailable" | "evidence-unavailable";
export type RelayEvidence = {
  reason: RelayReason; isolationDigest?: string; profileDigest?: string; criterionDigest?: string; pinDigest?: string;
  calibrationId?: string; direction?: "atMost" | "atLeast"; receiptIds?: string[];
};

type Measurement = { receiptId: string; checkId: string; value: number; finishedAt: string; cycle: RelayCycle };
type EvidenceSource = Pick<RelayEvidenceInput, "goal" | "objective" | "configured" | "setup" | "lookup" | "exploratory" | "delivery" | "permissionHistory">;
type Target = { subject: Extract<Subject, { subject: "criterion" }>; metric: RelayMetric; record: ObjectiveRecord };
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

function targetOf({ goal, objective, configured }: EvidenceSource, profile?: RelayProfile): Target | RelayReason {
  const state = readStoredRecord(objective, { kind: "goal", goalId: goal.id });
  if (state.kind !== "ready") return "objective-unsupported";
  const { record } = state;
  const active = passSubjects(record, "reviewed").filter(subject => subject.subject === "criterion" && subject.check.kind === "metric");
  const [subject] = active;
  if (active.length !== 1 || subject.subject !== "criterion" || subject.check.kind !== "metric" || subject.threshold.kind !== "bound" ||
    (subject.threshold.atMost === undefined) === (subject.threshold.atLeast === undefined)) return "objective-unsupported";
  const { check } = subject;
  if (configured.filter(command => commandDigest(command) === check.command).length !== 1 ||
    profile && (check.command !== profile.command || check.name !== profile.name || subject.threshold.unit !== profile.unit))
    return "objective-unsupported";
  const criterion = record.criteria.find(item => item.id === subject.id);
  if (criterion?.origin !== "owner" || criterion.producer !== "host" || record.statement.objective !== goal.objective ||
    record.criteria.find(item => item.id === "c0")?.statement !== goal.successCriteria) return "objective-unsupported";
  if (!isDeepStrictEqual(goal.allowedPaths, record.constraints.allowedPaths)) return "scope-changed";
  const paths = subject.pinned?.map(pin => pin.path);
  if (!paths || !subject.pinned || profile && (pinDigest(subject.pinned) !== profile.pinDigest ||
    ![profile.evaluator, ...profile.inputs].every(path => paths.includes(path)))) return "pins-unproven";
  if (goal.allowedPaths.includes(".") || pathsOverlap(goal.allowedPaths, paths)) return "evaluator-in-scope";
  const metric: RelayMetric = { id: subject.id, origin: criterion.origin, digest: definitionDigest(subject),
    command: subject.check.command, name: subject.check.name, bound: subject.threshold };
  return { subject, metric, record };
}

function environmentOf({ runner, golden, toolchain }: TeamCheckReceipt) {
  if (runner !== "sprite" || !golden?.sprite || !golden.checkpoint || !commit.test(golden.commit) ||
    !toolchain.nodeVersion || toolchain.nodeVersion === "unknown" || !toolchain.claudeVersion || toolchain.claudeVersion === "unknown" ||
    !toolchain.recipeVersion || !toolchain.runtimeDigest || !/^[a-f0-9]{64}$/.test(toolchain.runtimeDigest)) return;
  return digest({ runner, golden, toolchain });
}

function finalChecks({ setup, configured }: EvidenceSource, run: TeamRun) {
  const rows = run.checks.filter(row => row.revision === run.revision);
  if (rows.some(row => row.round === undefined || row.round > run.round)) return;
  const checks = rows.filter(row => row.round === run.round);
  const receipts = run.checkReceipts?.filter(row => row.revision === run.revision && row.round === run.round);
  if (receipts?.length !== 1 || run.establishChecks) return;
  const [receipt] = receipts;
  const commands = setup ? [setup, ...configured] : configured;
  if (!Number.isSafeInteger(run.round) || run.round < 0 || !Number.isSafeInteger(run.revision) || run.revision < 1 ||
    !z.uuid().safeParse(receipt.id).success || receipt.sourceCommit !== run.headCommit || receipt.outcome !== "passed" ||
    !receipt.finishedAt || checks.length !== commands.length || receipt.commands.length !== commands.length) return;
  for (const [index, command] of commands.entries()) {
    const check = checks[index], result = receipt.commands[index], phase = setup && index === 0 ? "setup" : undefined;
    if (check.receiptId !== receipt.id || check.headCommit !== run.headCommit || check.phase !== phase || result.phase !== phase ||
      check.status !== "passed" || result.status !== "passed" || check.exitCode !== 0 || result.exitCode !== 0 ||
      !isDeepStrictEqual(check.command, command) || !isDeepStrictEqual(result.command, command)) return;
  }
  return { checks, receipt, finishedAt: receipt.finishedAt };
}

function measurement(input: EvidenceSource, target: Target, stored: Stored, environment: string,
  lineage = stored.deliveryReviewLineage): Measurement | RelayReason {
  const { run, register, checkHead, deliveryReviewApproval } = stored;
  const { metric, subject } = target;
  const head = run.headCommit, pass = register?.pass;
  if (!stored.prepared || !z.uuid().safeParse(run.id).success || run.projectId !== input.goal.projectId || !head || !commit.test(head) || !isReviewed(run) ||
    !reviewedHead(stored) || run.register !== "on" || !run.goal) return "unreviewed";
  const batch = finalChecks(input, run);
  if (!batch || pass?.kind !== "reviewed" || pass.state !== "done" || pass.skipped || pass.revision !== run.revision ||
    pass.commit !== head || !pass.finishedAt || !(Date.parse(batch.finishedAt) <= Date.parse(pass.finishedAt))) return "checks-unproven";
  if (automaticMergeReviewReason({ run: { ...run, checkHead }, lineage, approval: deliveryReviewApproval,
    members: run.members })) return "unreviewed";
  if (environmentOf(batch.receipt) !== environment) return "measurement-changed";
  if (!pass.pins || pinReason(subject, head, pass.pins)) return "pins-unproven";
  const context = run.goal;
  const cycle: RelayCycle = {
    teamId: run.id, cycle: context.cycle, goalRevision: context.revision, status: run.status,
    parentRunId: context.parentRunId, headCommit: head, baseCommit: run.baseCommit, revision: run.revision,
    finalRound: run.round, allowedPaths: context.allowedPaths,
    review: { revision: run.review!.revision, head: checkHead, approved: true, checksPassed: true },
    pins: { head: pass.pins.head, criterion: metric.id, ...pass.pins.criteria[metric.id] },
    observations: stored.checkObservations,
  };
  const observation = relayObservation(cycle, metric);
  if (typeof observation === "string") return observation;
  const check = batch.checks.find(item => !item.phase && commandDigest(item.command) === metric.command);
  if (!check || observation.at !== check.finishedAt) return "stale-observation";
  const receipts = pass.receipts?.filter(receipt => receipt.subject === "criterion" && receipt.kind === "metric");
  if (receipts?.length !== 1) return "objective-changed";
  const [receipt] = receipts;
  const [expected] = receiptsFor([subject], { runId: run.id, revision: run.revision, kind: "reviewed", head, at: receipt.at,
    checks: batch.checks, configured: input.configured, observations: [observation], blobs: new Map() });
  if (!isDeepStrictEqual(receipt, expected) || !(Date.parse(batch.finishedAt) <= Date.parse(receipt.at) &&
    Date.parse(receipt.at) <= Date.parse(pass.finishedAt))) return "objective-changed";
  return { cycle, value: observation.value, receiptId: receipt.handle, checkId: batch.receipt.id, finishedAt: pass.finishedAt };
}

function calibrationOf(input: RelayEvidenceInput, target: Target, profile: RelayProfile) {
  const { calibration, heldOutApproval: _approval, ...fields } = profile;
  const frozen = Date.parse(calibration.frozenAt);
  if (!(frozen <= Date.parse(input.goal.createdAt))) return;
  const goalId = input.lookup(calibration.teamIds[0])?.run.goal?.id;
  if (!goalId || goalId === input.goal.id) return;
  const owner = input.calibrationOwner(goalId);
  if (owner?.goal.id !== goalId || owner.goal.projectId !== input.goal.projectId) return;
  const pair = owner.goal.cycles.slice(-2);
  if (!isDeepStrictEqual(pair.map(cycle => cycle.teamId), calibration.teamIds) ||
    pair.some(cycle => !cycle.finishedAt || !(Date.parse(cycle.finishedAt) <= frozen))) return;
  const observed = observeCalibration({ ...input, goal: owner.goal, objective: owner.objectiveRecord }, profile.evaluator, target.metric);
  if (!observed.measurements || !isDeepStrictEqual(observed.fields, fields) || observed.baseline !== calibration.baseline ||
    observed.measurements.some(row => !(Date.parse(row.finishedAt) <= frozen)) ||
    observed.observedDifference > calibration.tolerance || (calibration.deterministic && observed.observedDifference !== 0)) return;
  return observed.measurements;
}

function riskOf(run: TeamRun, features?: FeatureMap) {
  const { changes, tasks } = run;
  if (!changes || changes.headCommit !== run.headCommit || changes.truncated || !changes.files.length || !tasks.length ||
    tasks.some(task => task.status !== "integrated" || !task.paths.length || task.changedPaths?.truncated)) return "unknown";
  const paths = [...changes.files.map(file => file.path), ...tasks.flatMap(task => [...task.paths, ...(task.changedPaths?.paths ?? [])])];
  if (paths.some(path => !isOwnedPath(path) || !run.goal?.allowedPaths.some(root => root === path || path.startsWith(root + "/")))) return "unknown";
  if (tasks.some(task => task.risk === "elevated")) return "elevated";
  return taskRisk(paths, features);
}

function experiment({ run }: Stored, input: EvidenceSource) {
  return run.replay || run.relayApplied || run.searches?.length || run.routing?.mode === "auto" &&
    run.tasks.some(task => task.routing?.by === "router" && input.exploratory?.(run, task) !== false);
}

function permission({ run, unfencedAnswers }: Stored) {
  return unfencedAnswers?.length || run.members.some(member => member.permissionBlocked) ||
    run.permissionDecisions?.some(item => item.status !== "answered" && item.status !== "stale") ||
    run.permissionAgentDecisions?.some(item => item.result !== "allowed" && item.result !== "rejected") ||
    run.permissionRecovery?.requests.some(item => item.status !== "complete") ||
    run.decisions.some(item => item.interrupt && !item.answer);
}

function repair({ run, pending, verificationRecovery, reviewIntake }: Stored) {
  return pending || verificationRecovery || run.recovery && run.recovery.status !== "complete" ||
    run.deliveryRecovery && run.deliveryRecovery.status !== "complete" ||
    reviewIntake?.intents.some(intent => intent.state === "pending") ||
    run.reviewFeedback?.some(item => item.state === "CHANGES_REQUESTED" && item.outcome === "accepted");
}

function cycleMismatch(goal: ProductGoal, cycle: GoalCycle, { run }: Stored): RelayReason | undefined {
  const context = run.goal;
  if (run.id !== cycle.teamId || run.projectId !== goal.projectId || context?.id !== goal.id ||
    context.cycle !== cycle.cycle || run.createdAt !== cycle.startedAt || !cycle.finishedAt) return "cycle-gap";
  if (!(Date.parse(goal.createdAt) <= Date.parse(run.createdAt))) return "cycle-gap";
  if (cycle.goalRevision !== goal.revision || context.revision !== cycle.goalRevision) return "revision-changed";
  if (!isReviewed(cycle) || cycle.status !== run.status || (cycle.class && cycle.class !== "reviewed")) return "unreviewed";
  if (cycle.headCommit !== run.headCommit || cycle.baseCommit !== run.baseCommit || !commit.test(run.baseCommit)) return "parent-changed";
  if (!isDeepStrictEqual(context.allowedPaths, goal.allowedPaths)) return "scope-changed";
}

export function calibrationPreview(input: EvidenceSource, evaluator: string) {
  return observeCalibration(input, evaluator);
}

function observeCalibration(input: EvidenceSource, evaluator: string, expected?: RelayMetric) {
  const { goal, delivery } = input;
  if (goal.status === "cancelled") return { reason: "authority" };
  const target = targetOf(input);
  if (typeof target === "string") return { reason: target };
  if (expected && (expected.id !== target.metric.id || expected.digest !== target.metric.digest)) return { reason: "objective-changed" };
  const pins = target.subject.pinned!;
  const paths = pins.map(pin => pin.path);
  if (paths.length < 2 || new Set(paths).size !== paths.length || !paths.includes(evaluator)) return { reason: "pins-unproven" };
  const [prior, last] = goal.cycles.slice(-2);
  if (!prior || !last || prior.cycle + 1 !== last.cycle || prior.teamId === last.teamId) return { reason: "cycle-gap" };
  const baseline = prior.headCommit;
  if (!baseline || last.baseCommit !== baseline || last.headCommit !== baseline) return { reason: "baseline-changed" };
  const cycles = goal.cycles.slice(delivery?.mode === "merge" ? -3 : -2);
  const history: Stored[] = [];
  for (const cycle of cycles) {
    const stored = input.lookup(cycle.teamId);
    if (!stored) return { reason: "cycle-gap" };
    const reason = cycleMismatch(goal, cycle, stored);
    if (reason) return { reason };
    if (!isDeepStrictEqual(stored.run.delivery, delivery) || unresolvedOperation(stored.run, Boolean(stored.deliveryAttempt)) ||
      stored.run.permissionsRevokedAt || delivery && (cycle.branch !== stored.run.branch || cycle.workspace !== stored.run.workspace))
      return { reason: "authority" };
    if (experiment(stored, input)) return { reason: "experiment" };
    if (permission(stored)) return { reason: "permission" };
    if (repair(stored)) return { reason: "repair" };
    history.push(stored);
  }
  if (!input.permissionHistory(history)) return { reason: "authority" };
  const pair = history.slice(-2);
  const [first, second] = pair;
  if (!followsRelayParent(first.run, second) || !(Date.parse(prior.finishedAt!) <= Date.parse(last.startedAt))) return { reason: "cycle-gap" };
  const batch = finalChecks(input, first.run);
  if (!batch) return { reason: "checks-unproven" };
  const environmentDigest = environmentOf(batch.receipt);
  if (!environmentDigest) return { reason: "measurement-changed" };
  let lineage: Stored["deliveryReviewLineage"], anchorCheck: string | undefined;
  if (delivery?.mode === "merge") {
    const [anchor] = history;
    if (history.length !== 3 || cycles[0].cycle + 1 !== prior.cycle || !(Date.parse(cycles[0].finishedAt!) <= Date.parse(prior.startedAt)))
      return { reason: "cycle-gap" };
    lineage = mergedCalibrationLineage(anchor, pair, delivery);
    if (!lineage || !(Date.parse(anchor.run.deliveryReceipt!.reportedAt) <= Date.parse(cycles[0].finishedAt!)))
      return { reason: "unreviewed" };
    const merged = measurement(input, target, anchor, environmentDigest);
    if (typeof merged === "string") return { reason: merged };
    anchorCheck = merged.checkId;
  } else if (pair.some(item => item.run.status === "merged" || item.source?.startCommit)) return { reason: "authority" };
  const samples: Measurement[] = [];
  for (const stored of pair) {
    const sample = measurement(input, target, stored, environmentDigest, lineage);
    if (typeof sample === "string") return { reason: sample };
    if (sample.checkId === anchorCheck) return { reason: "checks-unproven" };
    samples.push(sample);
  }
  if (!relayObjectiveVersion(target.record, input.configured, pair)) return { reason: "objective-changed" };
  const [a, b] = samples;
  if (a.checkId === b.checkId || !Number.isFinite(Math.abs(a.value - b.value))) return { reason: "uncalibrated" };
  const { command, name, bound } = target.metric;
  const fields = relayProfileFields.safeParse({ command, name, unit: bound.unit, evaluator,
    inputs: paths.filter(path => path !== evaluator), pinDigest: pinDigest(pins), environmentDigest });
  if (!fields.success) return { reason: "objective-unsupported" };
  return { reason: "observed", fields: fields.data, baseline, teamIds: [prior.teamId, last.teamId],
    measurements: samples.map(({ checkId, finishedAt, value }) => ({ checkId, finishedAt, value })),
    observedDifference: Math.abs(a.value - b.value) };
}

function evaluate(input: RelayEvidenceInput, profile: RelayProfile, refs: Omit<RelayEvidence, "reason">): RelayReason {
  const { goal, requestId, cycle, parentRunId, baseCommit, capabilities: caps } = input;
  const profileDigest = relayProfileDigest(profile);
  refs.profileDigest = profileDigest;
  if (input.policy.mode === "auto" && !profile.heldOutApproval) return "approval-unavailable";
  const target = targetOf(input, profile);
  if (typeof target === "string") return target;
  const { metric, subject } = target;
  refs.criterionDigest = metric.digest;
  refs.pinDigest = profile.pinDigest;
  refs.direction = metric.bound.atMost === undefined ? "atLeast" : "atMost";
  const calibration = calibrationOf(input, target, profile);
  if (!calibration) return "uncalibrated";
  const calibrationId = digest({ calibration: profile.calibration, checks: calibration.map(sample => sample.checkId) });
  refs.calibrationId = calibrationId;

  const prior = goal.cycles.at(-2), last = goal.cycles.at(-1);
  if (!prior || !last || !z.uuid().safeParse(requestId).success || prior.cycle + 1 !== last.cycle || last.cycle + 1 !== cycle ||
    new Set([requestId, prior.teamId, last.teamId]).size !== 3) return "cycle-gap";
  const older = input.lookup(prior.teamId), current = input.lookup(last.teamId);
  if (!older || !current) return "cycle-gap";
  const mismatch = cycleMismatch(goal, prior, older) ?? cycleMismatch(goal, last, current);
  if (mismatch) return mismatch;
  const pair = [older, current];
  if (pair.some(item => riskOf(item.run, input.features) !== "normal")) return "risk";
  if (caps.experiment !== false || pair.some(item => experiment(item, input))) return "experiment";
  if (caps.pendingPermission !== false || pair.some(permission)) return "permission";
  if (caps.repair !== false || pair.some(repair)) return "repair";
  const olderStart = reviewedStart(older, input.delivery), currentStart = reviewedStart(current, input.delivery);
  if (!olderStart || !currentStart || !followsRelayParent(older.run, current) ||
    current.run.baseCommit !== olderStart || parentRunId !== current.run.id || baseCommit !== currentStart) return "parent-changed";
  if (input.delivery && (prior.workspace !== older.run.workspace || last.workspace !== current.run.workspace ||
    prior.branch !== older.run.branch || last.branch !== current.run.branch ||
    !(Date.parse(older.run.deliveryReceipt!.reportedAt) <= Date.parse(prior.finishedAt!) &&
      Date.parse(prior.finishedAt!) <= Date.parse(last.startedAt) && Date.parse(current.run.deliveryReceipt!.reportedAt) <= Date.parse(last.finishedAt!))))
    return "parent-changed";
  if (pair.some(item => item.relayProfileDigest !== profileDigest)) return "measurement-changed";
  const objectiveVersion = relayObjectiveVersion(target.record, input.configured, pair);
  if (!objectiveVersion) return "objective-changed";
  const before = measurement(input, target, older, profile.environmentDigest);
  if (typeof before === "string") return before;
  const after = measurement(input, target, current, profile.environmentDigest);
  if (typeof after === "string") return after;
  if (new Set([...calibration, before, after].map(item => item.checkId)).size !== 4) return "checks-unproven";
  refs.receiptIds = [before.receiptId, after.receiptId];
  const pinned = subject.pinned!;
  const versions = { profileDigest, pinDigest: profile.pinDigest, runnerClass: "sprite", toolchain: profile.environmentDigest,
    evaluator: pinDigest(pinned.filter(pin => pin.path === profile.evaluator)), inputs: pinDigest(pinned.filter(pin => profile.inputs.includes(pin.path))) };
  const comparable = { versions, activeMetrics: [metric], objectiveVersion };
  return goalRelayDecision({
    approved: true, command: profile.command, name: profile.name, unit: profile.unit, pinPaths: pinned.map(pin => pin.path), versions,
    calibration: { id: calibrationId, tolerance: profile.calibration.tolerance, deterministic: profile.calibration.deterministic,
      repeatedUnchangedBaseline: true, frozenBeforeWork: true },
  }, { ...caps, isolatedProvider: caps.isolatedProvider && (!input.delivery || caps.isolatedDelivery === true), ...comparable,
    requestId, cycle, parentRunId, baseCommit, goalRevision: goal.revision,
    allowedPaths: goal.allowedPaths, schedule: "allowed", risk: "normal" },
  { ...before.cycle, ...comparable }, { ...after.cycle, ...comparable }, input.used, { olderStart, currentStart });
}

export function relayEvidence(input: RelayEvidenceInput): RelayEvidence {
  const refs: Omit<RelayEvidence, "reason"> = {};
  let result: RelayEvidence;
  try {
    const policy = optimizationRelaySchema.safeParse(input.policy);
    if (!policy.success || policy.data.mode === "off" || !policy.data.profile) {
      result = { reason: "profile-unavailable" };
    } else {
      const reason = evaluate(input, policy.data.profile, refs);
      result = { reason, ...refs };
    }
  } catch {
    result = { reason: "evidence-unavailable", ...refs };
  }
  const tracer = input.tracer ?? NOOP_TRACER;
  if (tracer.enabled) tracer.record("git-delivery", input.parentRunId ?? input.requestId, "git.goal-evidence", {
    accepted: result.reason === "eligible" || result.reason === "target-met" || result.reason === "progress",
    source: (result.receiptIds?.length ?? 0) > 0 ? "host-receipt" : "none",
    receiptCount: result.receiptIds?.length ?? 0,
  });
  return result;
}
