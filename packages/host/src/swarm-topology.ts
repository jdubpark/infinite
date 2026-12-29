import { createHash } from "node:crypto";
import { z } from "zod";
import {
  artifactManifestSchema, compareManifests, gitObjectIdSchema as commit, manifestExpectationSchema, nextRelayTarget, objectiveSchema,
  pathCovered, sha256Schema, swarmTextSchema as id, verifyArtifactManifest, type ArtifactManifest,
} from "./swarm-manifest.js";

const count = z.int().nonnegative();
const width = z.int().min(1).max(256);
const fraction = z.number().min(0).max(1);
const paths = manifestExpectationSchema.shape.allowedPaths;
const ids = z.array(id).refine(names => names.length === new Set(names).size);
const signals = z.strictObject({
  budgetHeadroom: fraction,
  halted: z.boolean(),
  freeSlots: count,
  pendingVerifications: count,
  maxVerifierQueue: count,
  difficulty: fraction.optional(),
  improvementRate: fraction.optional(),
  stalledLegs: count.optional(),
});
const bounds = { minK: width, maxK: width };
const ordered = (range: { minK: number; maxK: number }) => range.minK <= range.maxK;
const scaling = signals.extend(bounds).refine(ordered);
export const swarmEnvironmentSchema = signals.extend({ authorityDigest: sha256Schema });
export type SwarmEnvironment = z.infer<typeof swarmEnvironmentSchema>;

export function computeDynamicK(input: z.input<typeof scaling>): number {
  const s = scaling.parse(input);
  if (s.halted || s.budgetHeadroom <= 0) return 0;
  const plateau = Math.min(1, (s.stalledLegs ?? 0) / 4);
  const demand = Math.max(plateau, s.difficulty ?? 0) * (1 - (s.improvementRate ?? 0));
  const desired = s.minK + Math.floor((s.maxK - s.minK) * demand * s.budgetHeadroom);
  return Math.max(0, Math.min(desired, s.freeSlots, s.maxVerifierQueue - s.pendingVerifications));
}

const taskSchema = z.strictObject({
  laneId: id,
  role: z.enum(["reader", "writer"]),
  integrationBranch: id.optional(),
  dependsOn: ids,
  allowedPaths: paths,
});
type Task = z.infer<typeof taskSchema>;

function validDag(tasks: Task[]): boolean {
  const edges = new Map(tasks.map(task => [task.laneId, task.dependsOn]));
  if (edges.size !== tasks.length) return false;
  const assigned: string[] = [];
  const seen = new Set<string>();
  const visiting = new Set<string>();
  function visit(name: string): boolean {
    if (seen.has(name)) return true;
    const parents = edges.get(name);
    if (!parents || visiting.has(name)) return false;
    visiting.add(name);
    if (!parents.every(visit)) return false;
    visiting.delete(name);
    seen.add(name);
    return true;
  }
  for (const task of tasks) {
    if (!visit(task.laneId)) return false;
    if (task.role === "reader" ? task.allowedPaths.length !== 0 : task.allowedPaths.length === 0) return false;
    if (task.allowedPaths.some(p => pathCovered(p, assigned) || assigned.some(a => pathCovered(a, [p])))) return false;
    assigned.push(...task.allowedPaths);
  }
  return true;
}

const relay = {
  maxLegs: z.int().positive().max(1024),
  maxStalledLegs: z.int().positive().max(1024),
  stepFraction: fraction.positive(),
};
const planSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("solo") }),
  z.strictObject({
    kind: z.literal("parallel-dag"),
    tasks: z.array(taskSchema).min(1).max(256).refine(validDag, "Invalid dependencies or overlapping writer paths"),
    maxWriters: z.int().min(1).max(4),
  }),
  z.strictObject({ kind: z.literal("fleet"), k: width }),
  z.strictObject({ kind: z.literal("relay"), ...relay }),
  z.strictObject({
    kind: z.literal("swarm-of-relays"), ...relay, ...bounds,
    diversityProbability: fraction.optional(),
  }).refine(ordered),
]);
type Plan = z.infer<typeof planSchema>;
export const swarmTopologyConfigSchema = z.strictObject({
  runId: id,
  baseCommit: commit,
  objective: objectiveSchema,
  expected: manifestExpectationSchema,
  plan: planSchema,
});
export type SwarmTopologyConfig = z.infer<typeof swarmTopologyConfigSchema>;

const result = { resultCommit: commit, resultTree: commit };
export const swarmTopologyEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("tick") }),
  z.strictObject({ kind: z.literal("resume"), running: ids, verifying: ids }),
  z.strictObject({ kind: z.literal("joined"), laneIds: ids, baseCommit: commit }),
  z.strictObject({ kind: z.literal("result"), assignmentId: id, ...result }),
  z.strictObject({ kind: z.literal("failed"), assignmentId: id }),
  z.strictObject({ kind: z.literal("verified"), assignmentId: id, manifest: artifactManifestSchema }),
]);
export type SwarmTopologyEvent = z.infer<typeof swarmTopologyEventSchema>;

const dispatchSchema = z.strictObject({
  kind: z.literal("dispatch"),
  assignmentId: id,
  laneId: id,
  legIndex: count,
  role: z.enum(["reader", "writer", "contestant", "relay-leg"]),
  baseCommit: commit,
  parentManifestId: z.uuid().optional(),
  cleanWorkspace: z.boolean(),
  targetScore: z.number().optional(),
  allowedPaths: paths,
}).refine(a => a.role === "relay-leg"
  ? a.cleanWorkspace && (a.parentManifestId === undefined) === (a.targetScore === undefined)
  : a.parentManifestId === undefined && a.targetScore === undefined && (a.role !== "contestant" || a.cleanWorkspace));
export const swarmKernelActionSchema = z.discriminatedUnion("kind", [
  dispatchSchema,
  z.strictObject({ kind: z.literal("join"), laneIds: ids.readonly(), mode: z.enum(["all", "quorum", "first-valid"]) }),
  z.strictObject({ kind: z.literal("verify"), assignmentId: id, ...result, oracleCommand: manifestExpectationSchema.shape.oracleCommand }),
  z.strictObject({ kind: z.literal("promote"), manifestId: z.uuid(), laneId: id, reason: id }),
  z.strictObject({ kind: z.literal("stop"), reason: id }),
  z.strictObject({ kind: z.literal("pause"), reason: id }),
  z.strictObject({ kind: z.literal("complete"), manifestId: z.uuid().optional() }),
]);
export type SwarmKernelAction = z.infer<typeof swarmKernelActionSchema>;

const laneSchema = z.strictObject({
  laneId: id,
  legIndex: count,
  stalledLegs: count,
  joinedBase: commit.optional(),
  parentManifestId: z.uuid().optional(),
  phase: z.enum(["idle", "joining", "rejoining", "reserved", "running", "queued", "verifying", "done", "failed", "retired"]),
  result: z.strictObject(result).optional(),
});
type Lane = z.infer<typeof laneSchema>;
const stateSchema = swarmTopologyConfigSchema.extend({
  version: z.literal(1),
  noChat: z.literal(true),
  status: z.enum(["active", "paused", "stopped", "complete"]),
  lanes: z.array(laneSchema).min(1).max(256),
  receipts: z.array(z.strictObject({
    assignmentId: id, manifestId: z.uuid(), receiptId: id, digest: sha256Schema,
  })),
  promoted: z.array(artifactManifestSchema),
  stalledLegs: count,
});
export type SwarmTopologyState = z.infer<typeof stateSchema>;
export type TopologyStep = { state: SwarmTopologyState; actions: SwarmKernelAction[] };

const isRelay = (plan: Plan): plan is Extract<Plan, { kind: "relay" | "swarm-of-relays" }> =>
  plan.kind === "relay" || plan.kind === "swarm-of-relays";
const finished = (l: Lane) => l.phase === "done" || l.phase === "failed" || l.phase === "retired";
const busy = (l: Lane) => l.phase === "running" || l.phase === "queued" || l.phase === "verifying";
const awaitingJoin = (lane: Lane) => lane.phase === "joining" || lane.phase === "rejoining";
export const promotionReason = (plan: Plan) => plan.kind === "parallel-dag" ? "owner-attested-task" : "owner-attested";
const branch = (task: Task) => task.integrationBranch ?? task.laneId;
const assignment = (s: SwarmTopologyConfig, lane: Lane, leg = lane.legIndex) =>
  `${s.runId.length}:${s.runId}:${lane.laneId}:${leg}`;
const laneName = (index: number) => `lane-${index + 1}`;
const newLane = (laneId: string): Lane => ({ laneId, phase: "idle", legIndex: 0, stalledLegs: 0 });
const initialWidth = (p: Plan) => p.kind === "parallel-dag" ? p.tasks.length
  : p.kind === "fleet" ? p.k : p.kind === "swarm-of-relays" ? p.minK : 1;

function taskFor(s: SwarmTopologyState, lane: Lane): Task | undefined {
  return s.plan.kind === "parallel-dag" ? s.plan.tasks.find(t => t.laneId === lane.laneId) : undefined;
}

function expectation(s: SwarmTopologyState, lane: Lane) {
  return {
    ...s.expected,
    allowedPaths: taskFor(s, lane)?.allowedPaths ?? s.expected.allowedPaths,
    requireCrossFamilyReview: s.expected.requireCrossFamilyReview ?? true,
  };
}

function reachedLimit(s: SwarmTopologyState): boolean {
  if (!isRelay(s.plan)) return false;
  const score = s.promoted.at(-1)?.verification.metrics[s.objective.metric];
  return score === (s.objective.direction === "maximize" ? Number.MAX_VALUE : -Number.MAX_VALUE);
}

function consistent(s: SwarmTopologyState): boolean {
  const { plan, lanes, promoted } = s;
  const n = initialWidth(plan);
  const maxWidth = plan.kind === "swarm-of-relays" ? plan.maxK : n;
  if (lanes.length < n || lanes.length > maxWidth) return false;
  const lastLeg = isRelay(plan) ? plan.maxLegs - 1 : 0;
  const candidates = plan.kind === "parallel-dag" ? lanes : [newLane(laneName(maxWidth - 1))];
  if (candidates.some(lane => !id.safeParse(assignment(s, lane, lastLeg)).success)) return false;
  const byId = new Map(lanes.map(l => [l.laneId, l]));
  const writers = new Set<string>();
  const artifacts = new Map<string, ArtifactManifest>();
  const receipts = new Map(s.receipts.map(r => [r.assignmentId, r]));
  if (receipts.size !== s.receipts.length || new Set(s.receipts.map(r => r.manifestId)).size !== receipts.size
    || new Set(s.receipts.map(r => r.receiptId)).size !== receipts.size) return false;
  let best: ArtifactManifest | undefined;
  const prefix = `${s.runId.length}:${s.runId}:`;
  for (const m of promoted) {
    const suffix = `:${m.legIndex}`;
    const laneId = m.assignmentId.startsWith(prefix) && m.assignmentId.endsWith(suffix)
      ? m.assignmentId.slice(prefix.length, -suffix.length) : undefined;
    const lane = laneId !== undefined ? byId.get(laneId) : undefined;
    const record = receipts.get(m.assignmentId);
    if (!lane || m.runId !== s.runId || m.legIndex > lane.legIndex || artifacts.has(m.manifestId)
      || !record || record.manifestId !== m.manifestId || record.receiptId !== m.verification.receiptId || record.digest !== m.digest
      || !verifyArtifactManifest(m, expectation(s, lane)).ok) return false;
    if (m.legIndex === lane.legIndex && (lane.phase !== "done" || m.parentManifestId !== lane.parentManifestId)) return false;
    if (taskFor(s, lane)?.role === "reader" && m.resultCommit !== m.sourceCommit) return false;
    const parent = m.parentManifestId && artifacts.get(m.parentManifestId);
    if (m.parentManifestId && (!isRelay(plan) || !parent)) return false;
    if (m.sourceCommit !== (parent ? parent.resultCommit : lane.joinedBase ?? s.baseCommit)) return false;
    if (plan.kind !== "parallel-dag") {
      if (!Object.hasOwn(m.verification.metrics, s.objective.metric) || best && compareManifests(m, best, s.objective) >= 0) return false;
      best = m;
    }
    artifacts.set(m.manifestId, m);
  }
  for (const [i, lane] of lanes.entries()) {
    const task = plan.kind === "parallel-dag" ? plan.tasks[i] : undefined;
    if (lane.laneId !== (task?.laneId ?? laneName(i))) return false;
    if (lane.phase === "retired" && !reachedLimit(s)) return false;
    if ((lane.phase === "queued" || lane.phase === "verifying") !== !!lane.result) return false;
    if (lane.parentManifestId && (!isRelay(plan) || !artifacts.has(lane.parentManifestId))) return false;
    if (!isRelay(plan) && (lane.legIndex !== 0 || lane.stalledLegs !== 0)) return false;
    if (isRelay(plan) && lane.legIndex >= plan.maxLegs) return false;
    if (!task?.dependsOn.length && (lane.joinedBase || awaitingJoin(lane))) return false;
    if (awaitingJoin(lane) && lane.joinedBase) return false;
    if (task) {
      if (!task.allowedPaths.every(p => pathCovered(p, s.expected.allowedPaths))) return false;
      if ((lane.phase !== "idle" || lane.joinedBase) && !task.dependsOn.every(dep => byId.get(dep)?.phase === "done")) return false;
      if (task.dependsOn.length && lane.phase !== "idle" && !awaitingJoin(lane) && !lane.joinedBase) return false;
      if (task.role === "writer" && busy(lane)) {
        if (writers.has(branch(task))) return false;
        writers.add(branch(task));
      }
      if (lane.phase === "done" && !artifacts.has(receipts.get(assignment(s, lane))?.manifestId ?? "")) return false;
    }
  }
  if (plan.kind === "parallel-dag" && writers.size > plan.maxWriters) return false;
  return s.status !== "complete" || (lanes.every(finished) && promoted.length > 0);
}

export const swarmTopologyStateSchema = stateSchema.refine(consistent, "The saved topology contradicts its plan or evidence");

export function createTopology(input: SwarmTopologyConfig): SwarmTopologyState {
  const config = swarmTopologyConfigSchema.parse(input);
  const { plan } = config;
  const lanes = Array.from({ length: initialWidth(plan) }, (_, i) =>
    newLane(plan.kind === "parallel-dag" ? plan.tasks[i].laneId : laneName(i)));
  return swarmTopologyStateSchema.parse({
    ...config, version: 1, noChat: true, status: "active", lanes, receipts: [], promoted: [], stalledLegs: 0,
  });
}

function stop(state: SwarmTopologyState, reason: string): TopologyStep {
  state.status = "stopped";
  return { state, actions: [{ kind: "stop", reason }] };
}

function settleLeg(s: SwarmTopologyState, lane: Lane, actions: SwarmKernelAction[], m?: ArtifactManifest) {
  const { plan, promoted, objective } = s;
  const best = promoted.at(-1);
  let improved = false;
  if (m && (plan.kind === "parallel-dag" || !best || compareManifests(m, best, objective) < 0)) {
    improved = !best || m.verification.metrics[objective.metric] !== best.verification.metrics[objective.metric];
    promoted.push(m);
    if (taskFor(s, lane)?.role !== "reader") {
      actions.push({ kind: "promote", manifestId: m.manifestId, laneId: lane.laneId, reason: promotionReason(plan) });
    }
  }
  delete lane.result;
  lane.phase = m ? "done" : "failed";
  if (!isRelay(plan)) return;
  lane.stalledLegs = improved ? 0 : lane.stalledLegs + 1;
  s.stalledLegs = improved ? 0 : s.stalledLegs + 1;
  if (!reachedLimit(s) && lane.legIndex + 1 < plan.maxLegs && lane.stalledLegs < plan.maxStalledLegs) {
    lane.legIndex++;
    delete lane.parentManifestId;
    lane.phase = "idle";
  }
}

function applyReceipt(s: SwarmTopologyState, lane: Lane, m: ArtifactManifest, actions: SwarmKernelAction[]) {
  const parent = s.promoted.find(p => p.manifestId === lane.parentManifestId);
  if (m.assignmentId !== assignment(s, lane) || m.runId !== s.runId || m.legIndex !== lane.legIndex
    || !lane.result || m.resultCommit !== lane.result.resultCommit || m.resultTree !== lane.result.resultTree
    || m.parentManifestId !== lane.parentManifestId || m.sourceCommit !== (parent?.resultCommit ?? lane.joinedBase ?? s.baseCommit)
    || s.receipts.some(r => r.assignmentId === m.assignmentId || r.manifestId === m.manifestId || r.receiptId === m.verification.receiptId)) return;
  const verdict = verifyArtifactManifest(m, expectation(s, lane));
  if (!verdict.ok && verdict.code !== "unverified") return;
  s.receipts.push({ assignmentId: m.assignmentId, manifestId: m.manifestId, receiptId: m.verification.receiptId, digest: m.digest });
  if (taskFor(s, lane)?.role === "reader" && m.resultCommit !== m.sourceCommit) return settleLeg(s, lane, actions);
  if (s.plan.kind !== "parallel-dag" && !Object.hasOwn(m.verification.metrics, s.objective.metric)) {
    return settleLeg(s, lane, actions);
  }
  settleLeg(s, lane, actions, verdict.ok ? m : undefined);
}

function onEvent(s: SwarmTopologyState, e: SwarmTopologyEvent, actions: SwarmKernelAction[]) {
  if (e.kind === "tick") return;
  if (e.kind === "resume") {
    for (const lane of s.lanes) {
      const key = assignment(s, lane);
      if (lane.phase === "running" || lane.phase === "reserved") lane.phase = e.running.includes(key) ? "running" : "reserved";
      if (lane.phase === "verifying" || lane.phase === "queued") lane.phase = e.verifying.includes(key) ? "verifying" : "queued";
      if (lane.phase === "joining") lane.phase = "rejoining";
    }
    return;
  }
  if (e.kind === "joined") {
    for (const lane of s.lanes) {
      const deps = taskFor(s, lane)?.dependsOn;
      if (!awaitingJoin(lane) || !deps || deps.length !== e.laneIds.length || !deps.every(d => e.laneIds.includes(d))) continue;
      lane.joinedBase = e.baseCommit;
      lane.phase = "idle";
    }
    return;
  }
  const lane = s.lanes.find(l => assignment(s, l) === e.assignmentId);
  if (!lane || (!busy(lane) && lane.phase !== "reserved")) return;
  if (e.kind === "failed") return settleLeg(s, lane, actions);
  if (e.kind === "result" && (lane.phase === "running" || lane.phase === "reserved")) {
    lane.result = { resultCommit: e.resultCommit, resultTree: e.resultTree };
    lane.phase = "queued";
  }
  if (e.kind === "verified" && lane.result) applyReceipt(s, lane, e.manifest, actions);
}

function requestJoins(s: SwarmTopologyState, actions: SwarmKernelAction[]) {
  if (s.plan.kind !== "parallel-dag") return;
  const completed = new Set(s.lanes.filter(l => l.phase === "done").map(l => l.laneId));
  const requested = new Set<string>();
  for (const [i, lane] of s.lanes.entries()) {
    const { dependsOn } = s.plan.tasks[i];
    if ((lane.phase !== "idle" && lane.phase !== "rejoining") || lane.joinedBase || !dependsOn.length || !dependsOn.every(d => completed.has(d))) continue;
    lane.phase = "joining";
    const laneIds = [...dependsOn].sort();
    const key = JSON.stringify(laneIds);
    if (requested.has(key)) continue;
    requested.add(key);
    actions.push({ kind: "join", laneIds, mode: "all" });
  }
}

function requestVerification(s: SwarmTopologyState, env: SwarmEnvironment, actions: SwarmKernelAction[]) {
  const verifying = s.lanes.filter(l => l.phase === "verifying").length;
  const external = Math.max(0, env.pendingVerifications - verifying);
  let room = env.maxVerifierQueue - external - verifying;
  for (const lane of s.lanes) {
    if (room <= 0) break;
    if (lane.phase !== "queued" || !lane.result) continue;
    lane.phase = "verifying";
    actions.push({ kind: "verify", assignmentId: assignment(s, lane), ...lane.result, oracleCommand: s.expected.oracleCommand });
    room--;
  }
  return external;
}

function relayParent(s: SwarmTopologyState, lane: Lane): ArtifactManifest | undefined {
  if (lane.phase === "reserved") return s.promoted.find(m => m.manifestId === lane.parentManifestId);
  const best = s.promoted.at(-1);
  const chance = s.plan.kind === "swarm-of-relays" ? s.plan.diversityProbability : 0;
  if (!best?.parentManifestId || !chance) return best;
  const draw = createHash("sha256").update(assignment(s, lane)).digest().readUInt32BE() / 2 ** 32;
  return draw < chance ? s.promoted.find(m => m.manifestId === best.parentManifestId) : best;
}

function dispatch(s: SwarmTopologyState, lane: Lane, task?: Task): SwarmKernelAction {
  const { plan, objective } = s;
  const parent = isRelay(plan) ? relayParent(s, lane) : undefined;
  const target = parent && isRelay(plan)
    ? nextRelayTarget(parent.verification.metrics[objective.metric], objective, plan.stepFraction) : undefined;
  if (parent) lane.parentManifestId = parent.manifestId;
  lane.phase = "running";
  return {
    kind: "dispatch", assignmentId: assignment(s, lane), laneId: lane.laneId, legIndex: lane.legIndex,
    role: task?.role ?? (plan.kind === "fleet" ? "contestant" : isRelay(plan) ? "relay-leg" : "writer"),
    baseCommit: parent?.resultCommit ?? lane.joinedBase ?? s.baseCommit,
    ...(parent && { parentManifestId: parent.manifestId, targetScore: target }),
    cleanWorkspace: true, allowedPaths: task?.allowedPaths ?? s.expected.allowedPaths,
  };
}

function schedule(s: SwarmTopologyState, env: SwarmEnvironment, external: number, actions: SwarmKernelAction[]) {
  const { lanes, plan } = s;
  const active = lanes.filter(busy).length;
  const available = Math.min(active + env.freeSlots, env.maxVerifierQueue - external);
  let desired = Math.min(available, lanes.length);
  if (plan.kind === "swarm-of-relays") {
    desired = computeDynamicK({
      minK: plan.minK, maxK: plan.maxK, budgetHeadroom: env.budgetHeadroom, halted: env.halted,
      freeSlots: Math.min(256, active + env.freeSlots), pendingVerifications: external, maxVerifierQueue: env.maxVerifierQueue,
      difficulty: env.difficulty, stalledLegs: env.stalledLegs ?? s.stalledLegs, improvementRate: env.improvementRate,
    });
    while (lanes.length < desired) lanes.push(newLane(laneName(lanes.length)));
  }
  let room = desired - active;
  const writers = new Set<string>();
  if (plan.kind === "parallel-dag") {
    for (const [i, lane] of lanes.entries()) {
      const task = plan.tasks[i];
      if (task.role === "writer" && busy(lane)) writers.add(branch(task));
    }
  }
  const ready = lanes.filter(l => l.phase === "idle" || l.phase === "reserved");
  ready.sort((a, b) => Number(b.phase === "reserved") - Number(a.phase === "reserved") || a.legIndex - b.legIndex);
  for (const lane of ready) {
    if (room <= 0) break;
    const task = taskFor(s, lane);
    if (task?.dependsOn.length && !lane.joinedBase) continue;
    if (task?.role === "writer" && plan.kind === "parallel-dag") {
      if (writers.size >= plan.maxWriters || writers.has(branch(task))) continue;
      writers.add(branch(task));
    }
    actions.push(dispatch(s, lane, task));
    room--;
  }
}

export function stepTopology(state: SwarmTopologyState, event: SwarmTopologyEvent, env: SwarmEnvironment): TopologyStep {
  const s = swarmTopologyStateSchema.parse(state);
  const host = swarmEnvironmentSchema.parse(env);
  const actions: SwarmKernelAction[] = [];
  if (s.status === "stopped" || s.status === "complete") return { state: s, actions };
  if (host.authorityDigest !== s.expected.authorityDigest) return stop(s, "authority-drift");
  const parsed = swarmTopologyEventSchema.safeParse(event);
  if (!parsed.success) return { state: s, actions };
  onEvent(s, parsed.data, actions);
  if (reachedLimit(s)) {
    for (const lane of s.lanes) if (lane.phase === "idle" || lane.phase === "reserved") lane.phase = "retired";
  }
  if (host.halted || host.budgetHeadroom <= 0) {
    if (s.status !== "paused") actions.push({ kind: "pause", reason: host.halted ? "halted" : "spend-fuse" });
    s.status = "paused";
  } else if (s.plan.kind === "parallel-dag" && s.lanes.some(l => l.phase === "failed")) {
    return stop(s, "dependency-failed");
  } else if (s.lanes.every(finished)) {
    const best = s.promoted.at(-1);
    if (!best) return stop(s, "no-verified-result");
    s.status = "complete";
    actions.push({ kind: "complete", ...(s.plan.kind !== "parallel-dag" && { manifestId: best.manifestId }) });
  } else {
    const external = requestVerification(s, host, actions);
    s.status = "active";
    requestJoins(s, actions);
    if (!reachedLimit(s)) schedule(s, host, external, actions);
  }
  return { state: s, actions: actions.map(a => swarmKernelActionSchema.parse(a)) };
}
