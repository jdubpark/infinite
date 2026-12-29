import assert from "node:assert/strict";
import test from "node:test";
import {
  artifactManifestSchema, compareManifests, createArtifactManifest, nextRelayTarget, verifyArtifactManifest,
  type ArtifactManifest, type ArtifactManifestInput, type ManifestExpectation,
} from "../packages/host/src/swarm-manifest.js";
import {
  computeDynamicK, createTopology, stepTopology, swarmKernelActionSchema, swarmTopologyStateSchema,
  type SwarmEnvironment, type SwarmKernelAction, type SwarmTopologyConfig, type SwarmTopologyEvent,
  type SwarmTopologyState, type TopologyStep,
} from "../packages/host/src/swarm-topology.js";
import { searchPolicy, searchStateSchema, step, teamSearchSchema, type RunView } from "../packages/host/src/search-engine.js";
import { rand } from "./outcome-sim-script.js";

const seed = Number(process.env.SWARM_SIM_SEED ?? 481516);
assert.ok(Number.isSafeInteger(seed));
const at = "2026-01-01T00:00:00.000Z";
const baseCommit = "b".repeat(40);
const runId = "sample-run";
const objective = { metric: "throughput", direction: "maximize" } as const;
const expected: ManifestExpectation = {
  authorityDigest: "a".repeat(64), expectedEnvironmentDigest: "e".repeat(64), oracleCommand: "check-throughput",
  expectedPins: [{ path: "checks/oracle", blob: "d".repeat(40), mode: "100755" }],
  allowedPaths: ["src"], requireCrossFamilyReview: true,
};
const host: SwarmEnvironment = {
  authorityDigest: expected.authorityDigest, budgetHeadroom: 1, halted: false,
  freeSlots: 256, maxVerifierQueue: 256, pendingVerifications: 0,
};
const relay = { maxLegs: 4, maxStalledLegs: 2, stepFraction: 0.1 };
const swarm = { kind: "swarm-of-relays", ...relay, minK: 2, maxK: 128 } as const;
type Plan = SwarmTopologyConfig["plan"];
type Dispatch = Extract<SwarmKernelAction, { kind: "dispatch" }>;
type Verify = Extract<SwarmKernelAction, { kind: "verify" }>;
type Engine = typeof stepTopology;
const tick = { kind: "tick" } as const;
const crash = { kind: "resume" as const, running: [], verifying: [] };
const initial = (plan: Plan) => createTopology({ runId, baseCommit, objective, expected, plan });
const launches = (out: TopologyStep) => out.actions.filter((a): a is Dispatch => a.kind === "dispatch");
const hex = (index: number) => index.toString(16).padStart(40, "0");

function dag(n: number): Extract<Plan, { kind: "parallel-dag" }> {
  const tasks = Array.from({ length: n }, (_, i) => ({
    laneId: `task-${i}`, role: "writer" as const, allowedPaths: [`src/part-${i}`],
    integrationBranch: `branch-${i % 7}`, dependsOn: i === n - 1 ? ["task-0", "task-1"] : [],
  }));
  return { kind: "parallel-dag", maxWriters: 4, tasks };
}

function capture(d: Dispatch, index: number) {
  return {
    kind: "result" as const, assignmentId: d.assignmentId,
    resultCommit: d.role === "reader" ? d.baseCommit : hex(2 * index + 1), resultTree: hex(2 * index + 2),
  };
}

function payload(d: Dispatch, index: number, score: number): ArtifactManifestInput {
  const { resultCommit, resultTree } = capture(d, index);
  return {
    version: 1, manifestId: `10000000-1000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    runId, assignmentId: d.assignmentId, createdAt: at, sourceCommit: d.baseCommit, resultCommit, resultTree,
    ...(d.parentManifestId && { parentManifestId: d.parentManifestId }), legIndex: d.legIndex,
    allowedPaths: d.allowedPaths, changedPaths: d.role === "reader" ? [] : [`${d.allowedPaths[0]}/output`],
    oracle: { command: expected.oracleCommand, pinnedFiles: expected.expectedPins, environmentDigest: expected.expectedEnvironmentDigest },
    verification: { receiptId: `check-${index}`, status: "passed", exitCode: 0, verifiedAt: at, durationMs: 10,
      metrics: { throughput: score, memory: 200 } },
    provenance: { authorProvider: "provider", authorModel: "model", authorFamily: "one",
      reviewerFamilies: ["two"], reviewedHead: resultCommit },
    authorityDigest: expected.authorityDigest,
  };
}

const verified = (manifest: ArtifactManifest) => ({ kind: "verified" as const, assignmentId: manifest.assignmentId, manifest });
const dispatchKeys = new Set(["kind", "assignmentId", "laneId", "legIndex", "role", "baseCommit", "parentManifestId",
  "cleanWorkspace", "targetScore", "allowedPaths"]);

function advance(before: SwarmTopologyState, event: SwarmTopologyEvent, env = host, engine: Engine = stepTopology) {
  const out = engine(before, event, env);
  const jobs = launches(out);
  const closed = before.status === "complete" || before.status === "stopped";
  if (closed) assert.deepEqual(out, { state: before, actions: [] }, "terminal");
  else if (env.authorityDigest !== before.expected.authorityDigest) {
    assert.ok(out.state.status === "stopped" && out.actions.length === 1 && out.actions[0].kind === "stop", "authority");
    assert.deepEqual(out.state.promoted, before.promoted, "authority");
  } else if (env.halted || env.budgetHeadroom === 0) {
    const invariant = env.halted ? "halt" : "spend";
    const reason = env.halted ? "halted" : "spend-fuse";
    assert.equal(out.state.status, "paused", invariant);
    assert.ok(!out.actions.some(a => a.kind === "dispatch" || a.kind === "join" || a.kind === "verify"), invariant);
    if (before.status !== "paused") assert.ok(out.actions.some(a => a.kind === "pause" && a.reason === reason), invariant);
  }
  if (env.pendingVerifications >= env.maxVerifierQueue) {
    assert.ok(!out.actions.some(a => a.kind === "dispatch" || a.kind === "verify"), "backpressure");
  }
  assert.ok(jobs.length <= env.freeSlots, "slots");
  assert.equal(out.state.noChat, true, "no-chat");
  const running = out.state.lanes.filter(l => ["running", "queued", "verifying"].includes(l.phase));
  const plan = before.plan;
  if (plan.kind === "parallel-dag") {
    const tasks = plan.tasks.filter(t => t.role === "writer" && running.some(l => l.laneId === t.laneId));
    assert.ok(tasks.length <= 4 && tasks.length <= plan.maxWriters, "writers");
    assert.equal(new Set(tasks.map(t => t.integrationBranch ?? t.laneId)).size, tasks.length, "branch");
    for (const d of jobs) {
      const task = plan.tasks.find(t => t.laneId === d.laneId)!;
      assert.deepEqual(d.allowedPaths, task.allowedPaths, "scope");
      for (const dep of task.dependsOn) {
        assert.equal(before.lanes.find(l => l.laneId === dep)?.phase, "done", "dependency");
      }
    }
  }
  if (plan.kind === "solo" || plan.kind === "relay") assert.ok(running.length <= 1, "single");
  for (const d of jobs) {
    assert.ok(Object.keys(d).every(key => dispatchKeys.has(key)), "prompt");
    if (d.role === "relay-leg") {
      assert.equal(d.cleanWorkspace, true, "clean");
      const parent = out.state.promoted.find(m => m.manifestId === d.parentManifestId);
      if (d.parentManifestId) assert.ok(parent, "lineage");
      assert.equal(d.baseCommit, parent?.resultCommit ?? baseCommit, "lineage");
      if (parent) assert.ok(d.targetScore !== undefined && d.targetScore > parent.verification.metrics.throughput, "threshold");
      else assert.equal(d.targetScore, undefined, "threshold");
    } else {
      assert.equal(d.targetScore, undefined, "prompt");
      assert.equal(d.parentManifestId, undefined, "isolation");
      if (plan.kind === "fleet") assert.ok(d.role === "contestant" && d.cleanWorkspace && d.baseCommit === baseCommit, "isolation");
    }
  }
  for (const action of out.actions) {
    if (action.kind === "verify") assert.equal(action.oracleCommand, before.expected.oracleCommand, "oracle");
    if (action.kind === "promote") {
      assert.ok(event.kind === "verified" && event.manifest.manifestId === action.manifestId, "evidence");
      const m = event.manifest;
      assert.ok(artifactManifestSchema.safeParse(m).success, "digest");
      assert.ok(m.provenance.reviewerFamilies.includes("two") && m.provenance.reviewedHead === m.resultCommit, "review");
      assert.ok(m.verification.status === "passed" && m.verification.exitCode === 0, "pass");
      assert.equal(action.reason, plan.kind === "parallel-dag" ? "owner-attested-task" : "owner-attested", "attestation");
      assert.ok(out.state.promoted.some(p => p.digest === m.digest), "evidence");
    }
    swarmKernelActionSchema.parse(action);
  }
  const restored = swarmTopologyStateSchema.parse(JSON.parse(JSON.stringify(out.state)));
  return { state: restored, actions: out.actions };
}

function simulate(plan: Plan, startSeed: number, expectedJobs: number) {
  const random = rand(startSeed);
  let state = initial(plan);
  const dispatched = new Map<string, { job: Dispatch; index: number }>();
  const executing = new Set<string>();
  const checking = new Map<string, Verify>();
  const scores = new Map<string, number>();
  let joined = false;
  let peak = 0;
  let faults = 0;
  const signals = plan.kind === "swarm-of-relays" ? { stalledLegs: 8 } : {};
  function send(event: SwarmTopologyEvent, limits: Partial<SwarmEnvironment> = {}) {
    const out = advance(state, event, { ...host, ...signals, pendingVerifications: checking.size, ...limits });
    state = out.state;
    for (const action of out.actions) {
      if (action.kind === "dispatch") {
        const prior = dispatched.get(action.assignmentId);
        if (prior) assert.deepEqual(action, prior.job, "replay");
        else dispatched.set(action.assignmentId, { job: action, index: dispatched.size + 1 });
        assert.ok(!executing.has(action.assignmentId) && !checking.has(action.assignmentId), "one execution");
        executing.add(action.assignmentId);
        if (plan.kind === "parallel-dag" && action.laneId === `task-${plan.tasks.length - 1}`) {
          assert.ok(joined && action.baseCommit === hex(9000), "joined base");
        }
      }
      if (action.kind === "verify") {
        const entry = dispatched.get(action.assignmentId)!;
        const result = capture(entry.job, entry.index);
        assert.equal(action.resultCommit, result.resultCommit);
        assert.equal(action.resultTree, result.resultTree);
        assert.ok(!checking.has(action.assignmentId), "one verifier");
        checking.set(action.assignmentId, action);
      }
      if (action.kind === "join") {
        assert.deepEqual(action, { kind: "join", laneIds: ["task-0", "task-1"], mode: "all" });
        joined = true;
        send({ kind: "joined", laneIds: [...action.laneIds], baseCommit: hex(9000) });
      }
      if (action.kind === "complete" && plan.kind !== "parallel-dag") {
        assert.equal(scores.get(action.manifestId!), Math.max(...scores.values()), "winner");
      }
    }
    peak = Math.max(peak, executing.size);
  }

  send(tick);
  for (let i = 0; i < 4 * expectedJobs && state.status !== "complete"; i++) {
    if (i === 0 || random.chance(0.06)) {
      const lost = random.pick([...executing, ...checking.keys()]);
      executing.delete(lost);
      checking.delete(lost);
      send({ kind: "resume", running: [...executing], verifying: [...checking.keys()] });
      assert.ok(executing.has(lost) || checking.has(lost), "lost action");
      faults++;
    }
    const assignmentId = random.pick([...executing, ...checking.keys()]);
    const { job, index } = dispatched.get(assignmentId)!;
    if (executing.delete(assignmentId)) {
      const congested = random.chance(0.12);
      send(capture(job, index), congested ? { pendingVerifications: host.maxVerifierQueue } : {});
      if (congested) send(tick);
    } else {
      assert.ok(checking.delete(assignmentId));
      const score = index === 1 ? 1000 : random.int(1, 999);
      const m = createArtifactManifest(payload(job, index, score));
      scores.set(m.manifestId, score);
      if (random.chance(0.08)) {
        send(verified({ ...m, resultTree: hex(9999) }));
        assert.ok(!state.promoted.some(p => p.manifestId === m.manifestId), "tamper");
      }
      const exhausted = random.chance(0.1);
      send(verified(m), exhausted ? { budgetHeadroom: 0 } : {});
      if (exhausted) send(tick);
      if (random.chance(0.05)) send(verified(m));
    }
  }
  assert.equal(state.status, "complete");
  assert.equal(executing.size + checking.size, 0);
  assert.equal(dispatched.size, expectedJobs);
  assert.ok(faults > 0);
  return peak;
}

test(`seed ${seed}: all five topologies recover lost work and only schema-valid owner-attested manifests advance`, () => {
  assert.equal(simulate({ kind: "solo" }, seed, 1), 1);
  assert.equal(simulate(dag(128), seed + 1, 128), 4);
  assert.equal(simulate({ kind: "fleet", k: 128 }, seed + 2, 128), 128);
  assert.equal(simulate({ kind: "relay", ...relay, maxStalledLegs: 128, maxLegs: 128 }, seed + 3, 128), 1);
  assert.equal(simulate({ ...swarm, maxLegs: 2 }, seed + 4, 256), 128);
});

function guards(engine: Engine) {
  const random = rand(seed);
  const state = initial({ ...swarm, minK: 1 });
  const send = (s: SwarmTopologyState, event: SwarmTopologyEvent, limits: Partial<SwarmEnvironment> = {}) =>
    advance(s, event, { ...host, ...limits }, engine);
  send(state, tick, { pendingVerifications: 256 });
  send(state, tick, { budgetHeadroom: 0 });
  send(state, tick, { freeSlots: 0 });
  const started = send(state, tick);
  assert.equal(launches(started).length, 1);
  const job = launches(started)[0];
  const index = random.int(1, 500);
  const result = capture(job, index);
  const p = payload(job, index, 100);
  const good = createArtifactManifest(p);
  const checking = send(started.state, result);
  const resumed = send(checking.state, crash);
  assert.deepEqual(resumed.actions, checking.actions, "replay");
  const waiting = checking.state;
  send(waiting, verified(good), { authorityDigest: "0".repeat(64) });
  const held = send(waiting, verified(good), { halted: true });
  assert.equal(held.state.promoted[0]?.digest, good.digest, "held outcome");
  assert.equal(launches(send(held.state, tick))[0]?.parentManifestId, good.manifestId, "held outcome");
  const invalid = [
    { ...good, digest: "0".repeat(64) },
    createArtifactManifest({ ...p, provenance: { ...p.provenance, reviewerFamilies: ["one"] } }),
    createArtifactManifest({ ...p, resultTree: hex(4000) }),
    createArtifactManifest({ ...p, runId: "another-run" }),
    createArtifactManifest({ ...p, sourceCommit: hex(4001) }),
    createArtifactManifest({ ...p, authorityDigest: "1".repeat(64) }),
  ];
  for (const bad of invalid) {
    const ignored = send(waiting, verified(bad));
    assert.deepEqual(ignored, { state: waiting, actions: [] }, "binding");
  }
  const next = send(waiting, verified(good));
  const successor = launches(next)[0];
  assert.equal(successor.parentManifestId, good.manifestId);
  assert.equal(successor.targetScore, 110);
  assert.deepEqual(launches(send(next.state, crash)), [successor], "replay");
  const suspended = send(next.state, crash, { budgetHeadroom: 0 });
  assert.equal(suspended.state.status, "paused");
  assert.deepEqual(launches(send(suspended.state, tick)), [successor], "replay");
  assert.deepEqual(send(next.state, verified(good)), { state: next.state, actions: [] }, "duplicate");
  const widened = send(next.state, tick, { stalledLegs: 5 });
  assert.equal(launches(widened).length, 127, "plateau");
  assert.ok(launches(widened).every(d => d.parentManifestId === good.manifestId));
  assert.equal(launches(send(widened.state, { kind: "failed", assignmentId: successor.assignmentId },
    { budgetHeadroom: 0.01, stalledLegs: 5 })).length, 0, "contraction");
  send(initial(dag(9)), tick);
  send(initial({ kind: "fleet", k: 3 }), tick);
  const failed = createArtifactManifest({ ...p, verification: { ...p.verification, status: "failed", exitCode: 1 } });
  assert.equal(send(waiting, verified(failed)).state.promoted.length, 0);
}

function changeActions(change: (a: SwarmKernelAction) => SwarmKernelAction): Engine {
  return (s, e, env) => {
    const out = stepTopology(s, e, env);
    out.actions = out.actions.map(change);
    return out;
  };
}

const mutations: [string, Engine][] = [
  ["backpressure", (s, e, env) => stepTopology(s, e, { ...env, pendingVerifications: 0 })],
  ["spend", (s, e, env) => stepTopology(s, e, { ...env, budgetHeadroom: 1 })],
  ["slots", (s, e, env) => stepTopology(s, e, { ...env, freeSlots: 256 })],
  ["authority", (s, e, env) => stepTopology(s, e, { ...env, authorityDigest: s.expected.authorityDigest })],
  ["halt", (s, e, env) => stepTopology(s, e, { ...env, halted: false })],
  ["held outcome", (s, e, env) => stepTopology(s, env.halted ? tick : e, env)],
  ["attestation", changeActions(a => a.kind === "promote" ? { ...a, reason: "unconfirmed" } : a)],
  ["clean", changeActions(a => a.kind === "dispatch" && a.role === "relay-leg" ? { ...a, cleanWorkspace: false } : a)],
  ["oracle", changeActions(a => a.kind === "verify" ? { ...a, oracleCommand: "other-check" } : a)],
  ["lineage", changeActions(a => a.kind === "dispatch" && a.parentManifestId ? { ...a, baseCommit } : a)],
  ["threshold", changeActions(a => a.kind === "dispatch" && a.parentManifestId ? { ...a, targetScore: 99 } : a)],
  ["prompt", changeActions(a => a.kind === "dispatch" ? { ...a, routingWeight: 1 } : a)],
  ["no-chat", (s, e, env) => {
    const out = stepTopology(s, e, env);
    Object.assign(out.state, { noChat: false });
    return out;
  }],
  ["isolation", changeActions(a => a.kind === "dispatch" && a.role === "contestant" ? { ...a, baseCommit: hex(20) } : a)],
  ["replay", (s, e, env) => stepTopology(s, e.kind === "resume" ? tick : e, env)],
  ["plateau", (s, e, env) => stepTopology(s, e, { ...env, stalledLegs: 0 })],
  ["writers", (s, e, env) => {
    const out = stepTopology(s, e, env);
    if (s.plan.kind === "parallel-dag") out.state.lanes[4].phase = "running";
    return out;
  }],
  ["scope", changeActions(a => a.kind === "dispatch" && a.role === "writer" ? { ...a, allowedPaths: ["."] } : a)],
  ["dependency", changeActions(a => a.kind === "dispatch" && a.laneId === "task-0"
    ? { ...a, laneId: "task-8", allowedPaths: ["src/part-8"] } : a)],
  ["branch", (s, e, env) => {
    const out = stepTopology(s, e, env);
    if (s.plan.kind === "parallel-dag") {
      out.state.lanes[3].phase = "idle";
      out.state.lanes[7].phase = "running";
    }
    return out;
  }],
  ["digest", (s, e, env) => {
    if (e.kind !== "verified" || e.manifest.digest !== "0".repeat(64)) return stepTopology(s, e, env);
    const { digest: _digest, ...body } = e.manifest;
    return stepTopology(s, verified(createArtifactManifest(body)), env);
  }],
  ["review", (s, e, env) => stepTopology({ ...s, expected: { ...s.expected, requireCrossFamilyReview: false } }, e, env)],
  ["pass", (s, e, env) => {
    const out = stepTopology(s, e, env);
    if (e.kind === "verified" && e.manifest.verification.status === "failed") {
      out.actions.push({ kind: "promote", manifestId: e.manifest.manifestId, laneId: s.lanes[0].laneId, reason: "accepted" });
    }
    return out;
  }],
];

test(`seed ${seed}: host gates reject mutations for their named invariants`, () => {
  guards(stepTopology);
  for (const [invariant, engine] of mutations) {
    assert.throws(() => guards(engine), (error: unknown) => error instanceof assert.AssertionError
      && error.message.split("\n")[0] === invariant, invariant);
  }
});

test("host capacity bounds both the target width and new dispatches at 256 lanes", () => {
  const signals = { minK: 2, maxK: 256, stalledLegs: 8, halted: false, freeSlots: 256,
    pendingVerifications: 0, maxVerifierQueue: 256, budgetHeadroom: 1 };
  assert.equal(computeDynamicK(signals), 256);
  assert.equal(computeDynamicK({ ...signals, halted: true }), 0);
  assert.equal(computeDynamicK({ ...signals, budgetHeadroom: 0 }), 0);
  assert.equal(computeDynamicK({ ...signals, improvementRate: 1 }), 2);
  assert.equal(computeDynamicK({ ...signals, freeSlots: 1 }), 1);
  assert.equal(computeDynamicK({ ...signals, pendingVerifications: 250 }), 6);
  assert.equal(computeDynamicK({ ...signals, stalledLegs: 0, difficulty: 1 }), 256);
  const widths = [1, 0.75, 0.5, 0.25, 0.01].map(budgetHeadroom => computeDynamicK({ ...signals, budgetHeadroom }));
  assert.ok(widths.every((k, i) => k >= 2 && (!i || k < widths[i - 1])));
  const state = initial({ ...swarm, maxK: 256 });
  assert.equal(launches(advance(state, tick, { ...host, stalledLegs: 10 })).length, 256);
  const limited = advance(state, tick, { ...host, pendingVerifications: 250, stalledLegs: 8 });
  assert.equal(launches(limited).length, 6);
  assert.equal(launches(advance(limited.state, tick, { ...host, pendingVerifications: 250, stalledLegs: 8 })).length, 0);
  const more = advance(limited.state, tick, { ...host, freeSlots: 2, stalledLegs: 8 });
  assert.equal(launches(more).length, 2);
  assert.throws(() => initial({ ...swarm, maxK: 257 }));
  assert.throws(() => initial({ ...swarm, minK: 10, maxK: 1 }));
  assert.throws(() => initial({ ...swarm, maxLegs: 1025 }));
  assert.throws(() => initial({ ...swarm, maxStalledLegs: 1025 }));
});

test("a relay stalls on ties and failures, and diversity can use an owner-attested ancestor", () => {
  for (const diversity of [false, true]) {
    const plan: Plan = diversity
      ? { ...swarm, maxLegs: 8, minK: 1, maxK: 1, diversityProbability: 1 }
      : { kind: "relay", ...relay, maxLegs: 8 };
    let out = advance(initial(plan), tick);
    const winners: ArtifactManifest[] = [];
    for (const [index, score] of [100, 200, 200].entries()) {
      const job = launches(out)[0];
      const m = createArtifactManifest(payload(job, index, score));
      out = advance(out.state, capture(job, index));
      out = advance(out.state, verified(m));
      if (index < 2) winners.push(m);
    }
    assert.deepEqual(out.state.promoted, winners);
    const corrupted = { ...winners[0], resultTree: hex(9999) };
    assert.ok(!swarmTopologyStateSchema.safeParse({ ...out.state, promoted: [corrupted, winners[1]] }).success);
    const job = launches(out)[0];
    assert.equal(job.baseCommit, winners[diversity ? 0 : 1].resultCommit);
    assert.equal(out.state.lanes[0].stalledLegs, 1);
    out = advance(out.state, { kind: "failed", assignmentId: job.assignmentId });
    assert.deepEqual(out.actions, [{ kind: "complete", manifestId: winners[1].manifestId }]);
    assert.equal(out.state.lanes[0].stalledLegs, 2);
    assert.equal(advance(out.state, crash).actions.length, 0);
  }
});

test("the DAG isolates four writers, admits readers, and refuses unsafe plans", () => {
  const p = dag(10);
  const readers = Array.from({ length: 124 }, (_, i) => ({
    laneId: `read-${i}`, role: "reader" as const, allowedPaths: [], dependsOn: [],
  }));
  const out = advance(initial({ ...p, tasks: [...p.tasks, ...readers] }), tick);
  assert.equal(launches(out).length, 128);
  const reader = launches(out).find(j => j.role === "reader")!;
  const bad = { ...capture(reader, 1), resultCommit: hex(222) };
  const checked = advance(out.state, bad);
  const m = createArtifactManifest({ ...payload(reader, 1, 50), resultCommit: bad.resultCommit,
    provenance: { ...payload(reader, 1, 50).provenance, reviewedHead: bad.resultCommit } });
  assert.equal(advance(checked.state, verified(m)).state.status, "stopped");
  assert.throws(() => initial({ ...p, maxWriters: 5 }));
  for (const patch of [{ dependsOn: ["task-9"] }, { dependsOn: ["missing"] }, { allowedPaths: ["src/part-1/file"] },
    { allowedPaths: ["outside"] }, { laneId: "task-1" }]) {
    assert.throws(() => initial({ ...p, tasks: [{ ...p.tasks[0], ...patch }, ...p.tasks.slice(1)] }));
  }
  const single = initial({ ...p, tasks: p.tasks.map(t => ({ ...t, integrationBranch: "shared" })) });
  assert.equal(launches(advance(single, tick)).length, 1);
  assert.ok(!swarmTopologyStateSchema.safeParse({ ...single, noChat: false }).success);
});

test("the DAG retains results and joined bases across a halt or budget pause", () => {
  for (const hold of [{ ...host, halted: true }, { ...host, budgetHeadroom: 0 }]) {
    const start = advance(initial(dag(3)), tick);
    let state = start.state;
    for (const [i, job] of launches(start).entries()) {
      const queued = advance(state, capture(job, i), hold);
      assert.equal(queued.state.lanes[i].phase, "queued");
      const checking = advance(queued.state, tick);
      assert.equal(checking.actions[0]?.kind, "verify");
      state = advance(checking.state, verified(createArtifactManifest(payload(job, i, 1))), hold).state;
      assert.equal(state.lanes[i].phase, "done");
    }
    const joining = advance(state, tick);
    assert.deepEqual(joining.actions, [{ kind: "join", laneIds: ["task-0", "task-1"], mode: "all" }]);
    const recovering = advance(joining.state, crash, hold);
    assert.deepEqual(advance(recovering.state, tick).actions, joining.actions);
    const joined = advance(recovering.state, { kind: "joined", laneIds: ["task-0", "task-1"], baseCommit: hex(50) }, hold);
    const resumed = advance(joined.state, tick);
    const [job] = launches(resumed);
    assert.equal(job.baseCommit, hex(50));
    const missing = advance(resumed.state, crash, hold);
    assert.equal(missing.state.lanes[2].phase, "reserved");
    const retry = advance(missing.state, tick);
    assert.deepEqual(launches(retry), [job]);
    const failed = advance(missing.state, { kind: "failed", assignmentId: job.assignmentId }, hold);
    assert.equal(failed.state.lanes[2].phase, "failed");
    assert.deepEqual(advance(failed.state, tick).actions, [{ kind: "stop", reason: "dependency-failed" }]);
  }
});

test("swarm limits cover generated assignment IDs, commands, paths and metric names", () => {
  const plan = dag(3);
  plan.tasks[2].laneId = "x".repeat(256);
  assert.throws(() => initial(plan));
  const oracleCommand = "x".repeat(1024);
  const start = advance(createTopology({ runId, baseCommit, objective, plan: { kind: "solo" },
    expected: { ...expected, oracleCommand } }), tick);
  const job = launches(start)[0];
  const checking = advance(start.state, capture(job, 1));
  assert.equal(checking.actions[0].kind, "verify");
  const p = payload(job, 1, 10);
  const path = "src/" + "x".repeat(1020);
  const valid = {
    ...p, changedPaths: [path], oracle: { ...p.oracle, command: oracleCommand },
    verification: { ...p.verification, metrics: { throughput: 10, ["m".repeat(64)]: 1 } },
  };
  assert.equal(advance(checking.state, verified(createArtifactManifest(valid))).state.status, "complete");
  assert.throws(() => createArtifactManifest({ ...valid, changedPaths: [path + "x"] }));
  assert.throws(() => createArtifactManifest({ ...valid, oracle: { ...p.oracle, command: oracleCommand + "x" } }));
  assert.throws(() => createArtifactManifest({ ...valid, verification: { ...p.verification, metrics: { ["m".repeat(65)]: 1 } } }));
  assert.throws(() => createArtifactManifest({ ...valid, provenance: { ...p.provenance, authorModel: "x".repeat(257) } }));
});

test("canonical manifests freeze evidence, bind review to the exact head and reject drift", () => {
  const d = launches(advance(initial({ kind: "solo" }), tick))[0];
  const p = payload(d, 42, 80);
  const m = createArtifactManifest(p);
  const same = createArtifactManifest({ ...p, verification: { ...p.verification, metrics: { memory: 200, throughput: 80 } } });
  assert.equal(m.digest, same.digest);
  assert.deepEqual(verifyArtifactManifest(JSON.parse(JSON.stringify(m)), expected), { ok: true });
  assert.ok(Object.isFrozen(m) && Object.isFrozen(m.verification.metrics) && Object.isFrozen(m.oracle.pinnedFiles[0]));
  assert.ok(!artifactManifestSchema.safeParse({ ...m, verification: { ...m.verification, override: true } }).success);
  const reject = (manifest: ArtifactManifest, code: string, against = expected) => {
    const result = verifyArtifactManifest(manifest, against);
    assert.ok(!result.ok && result.code === code, code);
  };
  reject({ ...m, verification: { ...m.verification, durationMs: 0 } }, "digest-mismatch");
  reject(m, "authority-drift", { ...expected, authorityDigest: "f".repeat(64) });
  reject(m, "oracle-mismatch", { ...expected, oracleCommand: "other" });
  reject(m, "env-drift", { ...expected, expectedEnvironmentDigest: "c".repeat(64) });
  for (const change of [{ blob: hex(33) }, { mode: "100644" }, { path: "checks/other" }]) {
    reject(m, "pin-drift", { ...expected, expectedPins: [{ ...expected.expectedPins[0], ...change }] });
  }
  reject(m, "scope-violation", { ...expected, allowedPaths: ["."] });
  reject(createArtifactManifest({ ...p, changedPaths: ["src2/file"] }), "scope-violation");
  reject(createArtifactManifest({ ...p, allowedPaths: ["."], changedPaths: ["checks/oracle"] }),
    "scope-violation", { ...expected, allowedPaths: ["."] });
  for (const path of ["../src", ".git/config", "src/../other", "src\\other", "/absolute"]) {
    assert.throws(() => createArtifactManifest({ ...p, changedPaths: [path] }));
  }
  for (const change of [{ reviewedHead: hex(91) }, { reviewerFamilies: [" ONE "] }, { authorFamily: undefined }]) {
    reject(createArtifactManifest({ ...p, provenance: { ...p.provenance, ...change } }), "same-family-review");
  }
  const nonzero = createArtifactManifest({ ...p, verification: { ...p.verification, exitCode: 1 } });
  reject(nonzero, "unverified");
  const missing = createArtifactManifest({ ...p, verification: { ...p.verification, metrics: {} } });
  const failed = createArtifactManifest({ ...p, legIndex: 0,
    verification: { ...p.verification, durationMs: 1, status: "failed", metrics: { throughput: 999 } } });
  const slower = createArtifactManifest({ ...p, verification: { ...p.verification, durationMs: 20 } });
  const later = createArtifactManifest({ ...p, legIndex: 1 });
  const higherId = createArtifactManifest(payload(d, 43, 80));
  const lower = createArtifactManifest(payload(d, 44, 7));
  const sorted = [m, higherId, slower, later, lower, missing, failed];
  assert.deepEqual([...sorted].reverse().sort((a, b) => compareManifests(a, b, objective)), sorted);
  const minimize = { ...objective, direction: "minimize" as const };
  assert.ok(compareManifests(lower, m, minimize) < 0);
  assert.ok(compareManifests({ ...m, resultCommit: hex(8) }, lower, objective) > 0);
  assert.equal(nextRelayTarget(-40, minimize, 0.25), -50);
  assert.equal(nextRelayTarget(-40, objective, 0.25), -30);
  assert.ok(nextRelayTarget(0, objective, 0.1) > 0);
});

test("recovery accounts for live workers and checks that reappear after a blocked replay", () => {
  const started = advance(initial({ kind: "solo" }), tick);
  const job = launches(started)[0];
  const waiting = advance(started.state, crash, { ...host, budgetHeadroom: 0 });
  const found = advance(waiting.state, { ...crash, running: [job.assignmentId] });
  assert.deepEqual(found.actions, []);
  const checking = advance(found.state, capture(job, 1));
  assert.equal(checking.actions[0].kind, "verify");
  const congested = advance(checking.state, crash, { ...host, pendingVerifications: host.maxVerifierQueue });
  const back = advance(congested.state, { ...crash, verifying: [job.assignmentId] }, { ...host, pendingVerifications: 1 });
  assert.deepEqual(back.actions, []);
  const done = advance(back.state, verified(createArtifactManifest(payload(job, 1, 100))));
  assert.equal(done.state.status, "complete");
});

test("a fleet cannot reuse a losing or failed assignment's manifest or receipt after a restart", () => {
  const fleet = advance(initial({ kind: "fleet", k: 4 }), tick);
  const jobs = launches(fleet);
  let state = fleet.state;
  const entries = jobs.map((job, i) => payload(job, i, [100, 80, 90, 120][i]));
  for (const [i, job] of jobs.entries()) {
    state = advance(state, capture(job, i)).state;
    if (i === 3) break;
    const p = entries[i];
    const m = createArtifactManifest(i === 2 ? { ...p, verification: { ...p.verification, status: "failed" } } : p);
    state = advance(state, verified(m)).state;
  }
  const winner = entries[3];
  for (const previous of entries.slice(1, 3)) {
    for (const patch of [{ manifestId: previous.manifestId },
      { verification: { ...winner.verification, receiptId: previous.verification.receiptId } }]) {
      const stale = createArtifactManifest({ ...winner, ...patch });
      assert.deepEqual(advance(state, verified(stale)), { state, actions: [] });
    }
  }
  const final = advance(state, verified(createArtifactManifest(winner)));
  assert.deepEqual(final.actions.at(-1), { kind: "complete", manifestId: winner.manifestId });
  assert.ok(!swarmTopologyStateSchema.safeParse({ ...final.state, receipts: [] }).success);
});

test("a finite numeric limit preserves the winning verification and ends further relay launches", () => {
  const out = advance(initial({ kind: "relay", ...relay }), tick);
  const job = launches(out)[0];
  const checked = advance(out.state, capture(job, 1));
  const m = createArtifactManifest(payload(job, 1, Number.MAX_VALUE));
  const done = advance(checked.state, verified(m));
  assert.deepEqual(done.actions.map(a => a.kind), ["promote", "complete"]);
  assert.equal(done.state.promoted[0].digest, m.digest);
});

test("Command Search admits 31 challengers and keeps the champion first in the 32 contestants", () => {
  assert.equal(searchPolicy().attempts, 3);
  assert.equal(teamSearchSchema.parse({ attempts: 5 }).attempts, 5);
  assert.equal(teamSearchSchema.safeParse({ attempts: 33 }).success, false);
  const policy = searchPolicy(teamSearchSchema.parse({ mode: "live", start: "together", attempts: 32 }));
  const candidates = Array.from({ length: 32 }, (_, i) => ({ profileId: `p-${i}`, family: `f-${i}`, limited: false }));
  const view: RunView = {
    now: at, policy, checkMinutes: 40, otherSearchWide: false, championFamily: "first", candidates,
    spareWorkerSlots: 32, freeSessionSlots: 32, spareAttempts: 35, widened: [],
  };
  const search = searchStateSchema.parse({
    id: "search", mode: "live", start: "together", state: "admitting", criterionId: "criterion", command: "check",
    decisionKey: "key", baseCommit, contestants: [{ memberId: "primary", profileId: "primary" }],
  });
  const armed = step(search, { kind: "base", outcome: "fail", ms: 5 }, view);
  const pending = searchStateSchema.parse(JSON.parse(JSON.stringify(armed.search))).pending!;
  assert.equal(pending.length, 31);
  assert.ok(!searchStateSchema.safeParse({ ...armed.search, pending: [...pending, "extra"] }).success);
  const challengers = pending.map((profileId, i) => ({ memberId: `m-${i}`, profileId }));
  const wide = step(armed.search, { kind: "started", launch: 1, challengers }, view);
  const { contestants } = searchStateSchema.parse(JSON.parse(JSON.stringify(wide.search)));
  assert.equal(contestants.length, 32);
  assert.equal(contestants[0].memberId, "primary");
  assert.ok(!searchStateSchema.safeParse({ ...wide.search, contestants: [...contestants, challengers[0]] }).success);
});
