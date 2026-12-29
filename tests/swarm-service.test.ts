import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ZodError } from "zod";
import { hashToken } from "../packages/host/src/config.js";
import { createApp } from "../packages/host/src/server.js";
import { createArtifactManifest, type ArtifactManifestInput } from "../packages/host/src/swarm-manifest.js";
import {
  SwarmRunService, type CreateSwarm, type SwarmResult, type SwarmRunView, type SwarmServiceOptions, type SwarmStepInput,
} from "../packages/host/src/swarm-service.js";
import type { SwarmKernelAction } from "../packages/host/src/swarm-topology.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import type { Config, Role } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { apiClient, inProcessHost, waitFor } from "./helpers.js";
import { rand } from "./outcome-sim-script.js";

const seed = Number(process.env.SWARM_SERVICE_SIM_SEED ?? 574013);
assert.ok(Number.isSafeInteger(seed));
const projectId = "rehearsal";
const relay = { kind: "relay", maxLegs: 6, maxStalledLegs: 3, stepFraction: 0.1 } as const;
const tick = { kind: "tick" } as const;
const at = "2026-01-01T00:00:00.000Z";
const expected = {
  allowedPaths: ["src"], authorityDigest: "a".repeat(64), oracleCommand: "check-result",
  expectedPins: [{ path: "checks/verify", blob: "b".repeat(40), mode: "100755" }],
  expectedEnvironmentDigest: "e".repeat(64), requireCrossFamilyReview: true,
};
type Dispatch = Extract<SwarmKernelAction, { kind: "dispatch" }>;
type Reply = { swarm: SwarmRunView; actions: SwarmKernelAction[] };
const launch = (actions: SwarmKernelAction[]) => {
  const dispatched = actions.find((a): a is Dispatch => a.kind === "dispatch");
  assert.ok(dispatched, "a runnable leg gets a dispatch");
  return dispatched;
};

function request(plan: CreateSwarm["plan"] = relay, requestId: string = randomUUID()): CreateSwarm {
  return { requestId, projectId, title: "Improve throughput", baseCommit: "c".repeat(40),
    objective: { metric: "score", direction: "maximize" }, expected, plan };
}

function result(job: Dispatch) {
  return {
    kind: "result" as const, assignmentId: job.assignmentId,
    resultCommit: job.role === "reader" ? job.baseCommit : (job.legIndex + 20).toString(16).padStart(40, "0"),
    resultTree: (job.legIndex + 50).toString(16).padStart(40, "0"),
  };
}

function evidence(runId: string, job: Dispatch, changes: Partial<ArtifactManifestInput> = {}) {
  const { resultCommit, resultTree } = result(job);
  const manifest = createArtifactManifest({
    version: 1, runId, manifestId: randomUUID(), assignmentId: job.assignmentId, createdAt: at,
    sourceCommit: job.baseCommit, resultCommit, resultTree, legIndex: job.legIndex,
    ...(job.parentManifestId ? { parentManifestId: job.parentManifestId } : {}),
    allowedPaths: job.allowedPaths, changedPaths: job.role === "reader" ? [] : [`${job.allowedPaths[0]}/change`],
    authorityDigest: expected.authorityDigest,
    oracle: { command: expected.oracleCommand, pinnedFiles: expected.expectedPins, environmentDigest: expected.expectedEnvironmentDigest },
    verification: { receiptId: randomUUID(), status: "passed", exitCode: 0, verifiedAt: at, durationMs: 50,
      metrics: { score: job.legIndex + 1 } },
    provenance: { authorProvider: "codex", authorModel: "gpt", authorFamily: "gpt", reviewerFamilies: ["claude"], reviewedHead: resultCommit },
    ...changes,
  });
  return { kind: "verified" as const, assignmentId: job.assignmentId, manifest };
}

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "swarm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t: TestContext) {
  const stateDir = directory(t);
  const key = randomBytes(32);
  const host = { halted: false, open: false, slots: 256 };
  const options: SwarmServiceOptions = {
    config: { stateDir, projects: [{ id: projectId, name: "Example", path: stateDir }], maxSessions: 256 },
    key,
    halt: { check: () => host.halted ? { state: "halted", scope: "host", haltId: "hold", at: 1 } : { state: "clear" } },
    fuse: { check: () => host.open ? { state: "open", scope: "host", cause: "launch-rate", ownerClose: true } : { state: "closed" } },
    manager: { freeSessionSlots: async () => host.slots },
  };
  const open = () => new SwarmRunService(options);
  const file = (id: string) => join(stateDir, "swarms", `${id}.sealed`);
  const bytes = (id: string) => readFileSync(file(id), "utf8");
  const read = (id: string) => unseal<{ view: SwarmRunView; receipts: Record<string, unknown> }>(key, `swarm:${id}`, bytes(id));
  return { host, options, open, file, bytes, read, key };
}

const problem = (code: string, status = 409) => (error: unknown) =>
  error instanceof TeamError && error.status === status && error.code === code;

const mutants = {
  "bypass-halt": "halt prevents creation",
  "skip-persist": "published state survives restart",
  "drop-receipt": "receipt survives restart",
  "allow-tampered-file": "corrupt records cannot be replaced",
  "allow-conflict-overwrite": "a request ID cannot change its plan",
} as const;

async function simulate(t: TestContext, mutant?: keyof typeof mutants) {
  const { host, options, open, file, bytes, read, key } = fixture(t);
  const random = rand(seed);
  let service = open();
  let serial = 0;
  const uuid = () => `10000000-0000-4000-8000-${(++serial).toString(16).padStart(12, "0")}`;
  let creation = request(relay, uuid());
  let id = creation.requestId;
  let current: SwarmRunView;
  let job: Dispatch;
  let lastStep: { input: SwarmStepInput; output: SwarmResult } | undefined;
  const verified = new Set<string>();
  const restart = () => { service = open(); };

  function invariants() {
    const saved = read(id);
    const view = service.get(id);
    assert.deepEqual(view, current, "published state survives restart");
    assert.deepEqual(saved.view, view, "a successful mutation publishes its whole effect");
    assert.ok(Object.keys(saved.receipts).length <= 256 && view.recentActions.length <= 64, "history stays bounded");
    assert.equal(view.topology.runId, id, "the record owns its topology");
    assert.equal(view.authorityDigest, expected.authorityDigest, "events cannot change the authority");
    assert.equal(view.topology.noChat, true, "agents cannot chat");
    if (view.operatorPaused) assert.equal(view.topology.status, "paused", "the operator pause survives ticks");
    assert.deepEqual(new Set(view.topology.promoted.map(m => m.digest)), verified, "only independently verified results advance");
    assert.equal(service.list().find(item => item.id === id)?.status, view.topology.status, "the list reports durable status");
  }

  function accept(output: SwarmResult) {
    const dispatch = output.actions.find((a): a is Dispatch => a.kind === "dispatch");
    if (dispatch) job = dispatch;
    if (host.halted || host.open || output.view.operatorPaused)
      assert.equal(output.actions.some(a => a.kind === "dispatch" || a.kind === "promote"), false, "holds block new work");
    current = output.view;
    invariants();
  }

  async function step(input: SwarmStepInput) {
    const output = await service.step(id, input);
    if (input.requestId) lastStep = { input, output };
    accept(output);
    return output;
  }

  host.halted = true;
  if (mutant === "bypass-halt") options.halt.check = () => ({ state: "clear" });
  await assert.rejects(service.create(creation), problem("halted"), mutants["bypass-halt"]);
  assert.equal(service.list().length, 0, "refusal leaves no run");
  host.halted = false;
  host.open = true;
  await assert.rejects(service.create(creation), problem("fuse-open"));
  assert.equal(service.list().length, 0, "the fuse prevents creation");
  host.open = false;
  const initial = await service.create(creation);
  job = launch(initial.actions);
  accept(initial);
  const input = { requestId: uuid(), event: tick };
  const original = await step(input);
  const previous = bytes(id);
  const pauseId = uuid();
  const paused = await service.pause(id, pauseId);
  if (mutant === "skip-persist") writeFileSync(file(id), previous);
  if (mutant === "drop-receipt") {
    const record = read(id);
    delete record.receipts[input.requestId];
    writeSealed(file(id), key, `swarm:${id}`, record);
  }
  restart();
  accept(paused);
  assert.deepEqual(await service.step(id, input), original, mutants["drop-receipt"]);
  invariants();
  assert.deepEqual(await service.pause(id, pauseId), paused, "a duplicate pause has its original receipt");
  invariants();
  await assert.rejects(service.resume(id, pauseId), problem("request-conflict"));
  invariants();
  await assert.rejects(service.step(id, { event: result(job) }), problem("swarm-paused"));
  invariants();
  assert.deepEqual((await step({ event: tick })).actions, [{ kind: "pause", reason: "operator-paused" }]);
  host.open = true;
  await assert.rejects(service.resume(id, uuid()), problem("fuse-open"));
  invariants();
  host.open = false;
  accept(await service.resume(id, uuid()));
  if (mutant === "allow-conflict-overwrite") {
    renameSync(file(id), file(id) + ".ignored");
    restart();
  }
  await assert.rejects(service.create({ ...creation, plan: { kind: "solo" } }), problem("request-conflict"), mutants["allow-conflict-overwrite"]);
  invariants();

  const damaged = request(relay, uuid());
  await service.create(damaged);
  const corrupt = bytes(id);
  writeFileSync(file(damaged.requestId), corrupt);
  if (mutant === "allow-tampered-file") renameSync(file(damaged.requestId), file(damaged.requestId) + ".ignored");
  restart();
  await assert.rejects(service.create(damaged), problem("swarm-unreadable"), mutants["allow-tampered-file"]);
  assert.deepEqual(service.unreadable(), [damaged.requestId]);
  assert.equal(bytes(damaged.requestId), corrupt);
  invariants();

  const kinds = ["tick", "pause", "resume", "retry", "conflict", "restart", "result", "failed", "bad", "tamper",
    "pass", "unverified", "halt", "fuse", "create", "stop"] as const;
  const prefix = ["result", "tamper", "bad", "pass", "failed", "result", "unverified", "fuse", "tick", "fuse",
    "tick", "restart", "retry", "conflict", "halt", "tick", "halt", "create", "stop"] as const;
  for (let i = 0; i < 110; i++) {
    const before = service.get(id);
    const { topology } = before;
    const ended = topology.status === "complete" || topology.status === "stopped";
    const phase = topology.lanes[0].phase;
    const kind = i < prefix.length ? prefix[i] : random.pick(kinds);
    if (kind === "halt") host.halted = !host.halted;
    else if (kind === "fuse") host.open = !host.open;
    else if (kind === "restart") restart();
    else if (kind === "retry" && lastStep) {
      assert.deepEqual(await service.step(id, lastStep.input), lastStep.output, "retries return the saved result");
    } else if (kind === "conflict" && lastStep) {
      await assert.rejects(service.step(id, { ...lastStep.input, signals: { freeSlots: 0 } }), problem("request-conflict"));
    } else if (kind === "create" || ended) {
      if (host.halted || host.open) {
        await assert.rejects(service.create(request(relay, uuid())), problem(host.halted ? "halted" : "fuse-open"));
      } else if (!ended) {
        assert.deepEqual((await service.create(creation)).view, before, "creation retries return the current run");
      } else {
        creation = request(relay, uuid());
        id = creation.requestId;
        lastStep = undefined;
        verified.clear();
        accept(await service.create(creation));
      }
    } else if (kind === "stop") {
      accept(await service.stop(id, uuid()));
      assert.equal(service.get(id).topology.status, "stopped");
    } else if (kind === "pause") {
      accept(await service.pause(id, uuid()));
      assert.equal(service.get(id).operatorPaused, true);
    } else if (kind === "resume") {
      if (host.halted || host.open) await assert.rejects(service.resume(id, uuid()), problem(host.halted ? "halted" : "fuse-open"));
      else accept(await service.resume(id, uuid()));
    } else if (before.operatorPaused || host.halted || host.open || kind === "tick") {
      const output = await step({ requestId: uuid(), event: tick });
      const status = before.operatorPaused ? "paused" : host.halted ? "stopped" : host.open ? "paused" : "active";
      assert.equal(output.view.topology.status, status, "the host controls admission");
    } else if (kind === "failed") {
      await step({ requestId: uuid(), event: { kind: "failed", assignmentId: job.assignmentId } });
    } else if (phase === "running") {
      const output = await step({ requestId: uuid(), event: result(job) });
      assert.equal(output.actions[0]?.kind, "verify", "results require verification");
    } else {
      const good = evidence(id, job);
      const { verification, provenance } = good.manifest;
      if (kind === "tamper") {
        await assert.rejects(service.step(id, { event: { ...good, manifest: { ...good.manifest, legIndex: 100 } } }), ZodError);
      } else if (kind === "bad") {
        const event = evidence(id, job, { provenance: { ...provenance, reviewerFamilies: [" GPT "] } });
        await assert.rejects(service.step(id, { event }), problem("same-family-review"));
      } else if (kind === "unverified") {
        const event = evidence(id, job, {
          verification: { ...verification, status: "failed", exitCode: 1 },
          provenance: { ...provenance, reviewerFamilies: [] },
        });
        const failed = await step({ requestId: uuid(), event });
        assert.equal(failed.view.topology.receipts.at(-1)?.receiptId, verification.receiptId, "a failed oracle releases its verification slot");
      } else {
        verified.add(good.manifest.digest);
        const output = await step({ requestId: uuid(), event: good });
        assert.ok(output.actions.some(a => a.kind === "promote" && a.manifestId === good.manifest.manifestId));
      }
    }
    invariants();
  }
  await service.close();
}

test(`swarm recovery and admission hold for seed ${seed}`, async t => {
  t.diagnostic(`SWARM_SERVICE_SIM_SEED=${seed}`);
  await simulate(t);
  for (const mutant of Object.keys(mutants) as (keyof typeof mutants)[]) {
    await assert.rejects(simulate(t, mutant), new RegExp(mutants[mutant]), mutant);
  }
});

test("the host bounds dynamic lanes, verification pressure and restart dispatch", async t => {
  const { open, host, options } = fixture(t);
  const service = open();
  const plan = { ...relay, kind: "swarm-of-relays", minK: 1, maxK: 256 } as const;
  const { view, actions } = await service.create({ ...request(plan), maxVerifierQueue: 256 });
  const id = view.id;
  const job = launch(actions);
  assert.equal(actions.length, 1);
  const signals = { freeSlots: 300, difficulty: 1, maxVerifierQueue: 300, budgetHeadroom: 1 };
  host.slots = 4;
  const tickWith = (overrides: SwarmStepInput["signals"] = {}) => service.step(id, { event: tick, signals: { ...signals, ...overrides } });
  assert.equal((await tickWith({ pendingVerifications: 256 })).actions.length, 0);
  assert.equal((await tickWith({ improvementRate: 1 })).actions.length, 0);
  const extra = await tickWith();
  assert.equal(extra.actions.length, 3);
  assert.equal((await tickWith()).actions.length, 0, "a tick cannot reuse occupied slots");
  host.open = true;
  const held = await tickWith();
  assert.deepEqual(held.actions, [{ kind: "pause", reason: "spend-fuse" }]);
  await assert.rejects(service.step(id, { event: result(job), signals }), problem("fuse-open"));
  host.open = false;
  host.slots = 256;
  const wide = await tickWith();
  assert.equal(wide.actions.length, 252);
  assert.equal(wide.view.topology.lanes.length, 256);
  assert.equal(wide.view.recentActions.length, 64);
  const waiting = await service.step(id, { event: result(job), signals: { maxVerifierQueue: 0 } });
  assert.equal(waiting.view.topology.lanes[0].phase, "queued");
  const verifying = await service.step(id, { event: tick });
  assert.equal(verifying.actions[0]?.kind, "verify");
  const restored = open();
  const restart = await restored.reconcileRestart(id, { running: [], verifying: [] });
  assert.deepEqual(restart.actions.filter(a => a.kind === "verify"), verifying.actions);
  assert.equal(restart.view.topology.lanes.filter(l => l.phase === "reserved").length, 255);
  const redispatched = await restored.step(id, { event: tick, signals });
  assert.deepEqual(redispatched.actions, [...extra.actions, ...wide.actions]);
  options.config.projects = [];
  await assert.rejects(restored.step(id, { event: tick }), problem("unknown-project", 404));
  await restored.close();
});

test("a pending result cannot advance after a project rebind or a halt during admission", async t => {
  const { open, options, host } = fixture(t);
  const service = open();
  const body = request();
  const id = body.requestId;
  const job = launch((await service.create(body)).actions);
  const pending = await service.step(id, { event: result(job) });
  const input = { requestId: randomUUID(), event: evidence(id, job) };
  const project = options.config.projects[0];
  const original = project.path;
  project.path = directory(t);
  const recovered = open();
  await assert.rejects(recovered.step(id, input), problem("authority-drift"));
  assert.deepEqual(recovered.get(id), pending.view);
  project.path = original;
  options.manager.freeSessionSlots = async () => {
    host.halted = true;
    return 20;
  };
  const stopped = await recovered.step(id, input);
  assert.deepEqual(stopped.actions, [{ kind: "stop", reason: "halted" }]);
  assert.deepEqual(open().get(id).topology.promoted, []);
});

test("a failed sync leaves only published effects and receipts visible", async t => {
  const { open, bytes } = fixture(t);
  const service = open();
  const { view } = await service.create(request());
  const id = view.id;
  const original = bytes(id);
  const pauseId = randomUUID();
  const sync = fs.fsyncSync;
  let failDirectory = false;
  const fault = t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).isDirectory() === failDirectory) throw new Error("Simulated sync failure");
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(service.pause(id, pauseId), problem("write-failed", 503));
    assert.equal(bytes(id), original);
    assert.deepEqual(service.get(id), view);
    failDirectory = true;
    await assert.rejects(service.pause(id, pauseId), problem("write-failed", 503));
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  const published = bytes(id);
  const paused = await service.pause(id, pauseId);
  assert.equal(paused.view.operatorPaused, true);
  assert.deepEqual(open().get(id), paused.view);
  assert.equal(bytes(id), published, "retry does not repeat a published operation");
});

test("the service drains concurrent actions, prunes receipts in order and keeps the creation fingerprint", async t => {
  const { open, read, file, bytes, key } = fixture(t);
  const service = open();
  const body = request();
  const id = body.requestId;
  await assert.rejects(service.create({ ...body, projectId: "missing" }), problem("unknown-project", 404));
  assert.throws(() => service.get(id), problem("swarm-not-found", 404));
  const [created, duplicate] = await Promise.all([service.create(body), service.create(body)]);
  assert.deepEqual(created.view, duplicate.view);
  assert.equal(duplicate.actions.length, 0);
  const ids = Array.from({ length: 257 }, () => randomUUID());
  const steps = ids.map(requestId => service.step(id, { requestId, event: tick }));
  const closing = service.close();
  await assert.rejects(service.stop(id, randomUUID()), problem("swarm-closed", 503));
  const results = await Promise.all(steps);
  await closing;
  assert.deepEqual(Object.keys(read(id).receipts), ids.slice(1));
  const restored = open();
  await assert.rejects(restored.create({ ...body, title: "New task" }), problem("request-conflict"));
  assert.deepEqual(await restored.step(id, { event: tick, requestId: ids[1] }), results[1]);
  created.view.topology.status = "stopped";
  assert.equal(restored.get(id).topology.status, "active");
  const invalid = read(id);
  invalid.view.topology.status = "complete";
  writeSealed(file(id), key, `swarm:${id}`, invalid);
  const damaged = bytes(id);
  await assert.rejects(restored.stop(id, randomUUID()), problem("swarm-unreadable"));
  assert.deepEqual(open().unreadable(), [id]);
  assert.equal(bytes(id), damaged);
});

test("provider discovery keeps custom commands private and headless sessions use a direct process", { timeout: 60000 }, async t => {
  const host = await inProcessHost({ configure(config) {
    config.enableDemo = false;
    config.maxSessions = 1;
    config.agents = { grok: { command: process.execPath, args: ["-e", 'console.log(JSON.stringify({type:"text",text:"direct output"}))'] } };
    Object.assign(config, { customDrivers: {
      external: { command: "fixture-driver", args: ["private-argument"], family: "claude", executionClass: "structured-headless" },
    } });
  } });
  t.after(() => host.stop());
  const api = host.fetchApi;
  const me = await api("/me", "viewer");
  assert.equal(me.status, 200);
  assert.equal(me.body.capabilities.headlessTransport, 1);
  assert.deepEqual(me.body.capabilities.swarms, { enabled: true, maxLanes: 256 });
  for (const role of ["owner", "controller", "viewer"] as const) {
    const directory = await api("/providers", role);
    assert.equal(directory.status, 200);
    const drivers = directory.body.providers as { id: string; builtIn: boolean; configured: boolean; supportsStructuredStream: boolean;
      ownerOnlyPrompts: boolean; trust: { supportsAutoMergeReview: boolean; usageCovered: boolean; defaultFamily?: string } }[];
    assert.ok(drivers.some(d => d.id === "grok" && d.builtIn && d.configured));
    assert.ok(drivers.some(d => d.id === "claude" && !d.configured));
    assert.ok(!drivers.some(d => d.id === "demo"));
    const custom = drivers.find(d => d.id === "external");
    assert.ok(custom && custom.configured && !custom.builtIn && custom.supportsStructuredStream);
    assert.equal(custom.ownerOnlyPrompts, true);
    assert.equal(custom.trust.supportsAutoMergeReview, false);
    assert.equal(custom.trust.usageCovered, false);
    assert.equal(custom.trust.defaultFamily, undefined);
    assert.doesNotMatch(JSON.stringify(custom), /fixture-driver|private-argument|"config"/);
  }
  const session = { provider: "grok", projectId, title: "Direct session" };
  for (const [fields, reason] of [
    [{ transport: "headless", localUi: true }, "Headless transport requires a new direct host process"],
    [{ transport: "headless", backend: "cmux" }, "cmux does not support headless transport or protocol"],
    [{ protocol: "text", backend: "cmux" }, "cmux does not support headless transport or protocol"],
    [{ protocol: "jsonl" }, "Headless protocol requires headless transport"],
    [{ transport: "pty", protocol: "text" }, "Headless protocol requires headless transport"],
  ] as const) {
    const refusal = await api("/sessions", "owner", { ...session, ...fields, requestId: randomUUID() });
    assert.equal(refusal.status, 400);
    assert.equal(refusal.body.error, reason);
  }
  assert.equal((await api("/sessions", "owner", { ...session, provider: "external", requestId: randomUUID() })).status, 400);
  const target = { scope: "project", projectId };
  assert.equal((await api("/halt", "owner", { ...target, requestId: randomUUID() })).status, 200);
  const held = await api("/sessions", "owner", { ...session, requestId: randomUUID(), transport: "headless" });
  assert.equal(held.status, 409);
  assert.equal(held.body.code, "halted");
  const barred = await api("/swarms", "owner", request());
  assert.equal(barred.status, 409);
  assert.equal(barred.body.code, "halted");
  assert.equal((await api("/halt/release", "owner", { ...target, requestId: randomUUID() })).status, 200);
  const plan = request();
  await host.manager.withSpriteSlot(randomUUID(), async () => {
    const deferred = await api("/swarms", "owner", plan);
    assert.equal(deferred.status, 201);
    assert.deepEqual(deferred.body.actions, [], "the last slot belongs to an unpublished session");
  });
  const scheduled = await api(`/swarms/${plan.requestId}/events`, "owner", { event: tick });
  assert.equal(launch(scheduled.body.actions).role, "relay-leg");
  assert.equal((await api(`/swarms/${plan.requestId}/stop`, "owner", { requestId: randomUUID() })).status, 200);
  for (const protocol of [undefined, "text"] as const) {
    const id = randomUUID();
    const response = await api("/sessions", "owner", { ...session, requestId: id, transport: "headless", protocol });
    assert.equal(response.status, 201);
    assert.equal(response.body.runtime.transport, "headless");
    assert.equal(response.body.runtime.protocol, protocol ?? "jsonl");
    assert.equal(response.body.runtime.location, host.config.environment);
    const path = `/sessions/${id}`;
    const exited = await waitFor(async () => (await api(path)).body, body => body.status === "exited", 20000);
    assert.equal(exited.exitCode, 0);
    assert.equal(exited.resumable, false);
    const output = host.manager.events(id, 0, 100, new Set(["output"])).events.map(e => e.data.text).join("");
    if (protocol === "text") assert.match(output, /"text":"direct output"/);
    else assert.equal(output, "direct output");
    const resume = await api(path + "/resume", "owner", { requestId: randomUUID() });
    assert.equal(resume.status, 409);
    assert.equal(resume.body.error, "Headless sessions cannot be resumed interactively");
  }
});

function httpFixture(t: TestContext) {
  const root = directory(t);
  const key = randomBytes(32);
  const tokens: Record<Role, string> = {
    owner: randomBytes(32).toString("hex"), viewer: randomBytes(32).toString("hex"), controller: randomBytes(32).toString("hex"),
  };
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const config: Config = {
    stateDir: join(root, "state"), runDir: join(root, "run"), keyFile: join(root, "key"), port: 0, origin: "http://127.0.0.1",
    tokens: (Object.keys(tokens) as Role[]).map(role => ({ role, id: role, label: role, hash: hashToken(tokens[role]) })),
    projects: [{ id: projectId, name: "Example", path: workspace }], environment: "local", agents: {}, enableDemo: false, maxSessions: 16,
  };
  writeFileSync(config.keyFile, key, { mode: 0o600 });
  return async () => {
    const host = createApp(config, key);
    await new Promise<void>(resolve => host.server.listen(0, "127.0.0.1", resolve));
    const address = host.server.address();
    assert.ok(address && typeof address !== "string");
    config.port = address.port;
    const api = apiClient(`http://127.0.0.1:${address.port}`, tokens);
    const close = async () => {
      const closed = host.closeConnections();
      await new Promise<void>(resolve => host.server.close(() => resolve()));
      await closed;
      await host.missions.idle();
      await host.teams.idle();
    };
    return { api, close };
  };
}

test("owner swarm actions survive an HTTP restart and read roles cannot change either plan", { timeout: 60000 }, async t => {
  const start = httpFixture(t);
  const body = request();
  const id = body.requestId;
  const path = `/swarms/${id}`;
  const events = path + "/events";
  const dag = request({ kind: "parallel-dag", maxWriters: 1, tasks: [
    { laneId: "inspect", role: "reader", dependsOn: [], allowedPaths: [] },
    { laneId: "change", role: "writer", dependsOn: ["inspect"], allowedPaths: ["src"] },
  ] });
  const dagPath = `/swarms/${dag.requestId}`;
  const control = { requestId: randomUUID() };
  const first = await start();
  let saved: Reply;
  let reviewed: SwarmStepInput;
  let promotion: Reply;
  try {
    const { api } = first;
    assert.equal((await api("/swarms", null)).status, 401);
    assert.equal((await api(`/swarms/${randomUUID()}`)).status, 404);
    const created = await api("/swarms", "owner", body);
    assert.equal(created.status, 201);
    const relayStart: Reply = created.body;
    assert.equal(relayStart.swarm.id, id);
    assert.equal(relayStart.swarm.maxVerifierQueue, 16);
    const job = launch(relayStart.actions);
    assert.equal(job.role, "relay-leg");
    const parallel = await api("/swarms", "owner", dag);
    assert.equal(parallel.status, 201);
    const reader = launch(parallel.body.actions);
    assert.equal(reader.role, "reader");
    assert.equal(parallel.body.actions.length, 1);
    for (const role of ["viewer", "controller"] as const) {
      const list = await api("/swarms", role);
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.unreadable, []);
      assert.deepEqual(list.body.swarms.map((s: { id: string }) => s.id).sort(), [id, dag.requestId].sort());
      assert.equal("topology" in list.body.swarms[0], false);
      assert.deepEqual((await api(path, role)).body, relayStart.swarm);
      assert.equal((await api("/swarms", role, request())).status, 403);
      assert.equal((await api(events, role, { event: result(job) })).status, 403);
      for (const operation of ["pause", "resume", "stop"]) {
        assert.equal((await api(`${path}/${operation}`, role, control)).status, 403);
      }
    }
    assert.deepEqual((await api(path)).body, relayStart.swarm);
    assert.equal((await api("/swarms", "owner", { ...body, title: "Changed" })).status, 409);
    const captured = { requestId: randomUUID(), event: result(job) };
    const pending = await api(events, "owner", captured);
    assert.equal(pending.status, 200);
    assert.equal(pending.body.actions[0].kind, "verify");
    assert.equal(pending.body.actions[0].oracleCommand, expected.oracleCommand);
    assert.deepEqual(pending.body.swarm.topology.promoted, []);
    const valid = evidence(id, job);
    const { provenance } = valid.manifest;
    const rejected = [
      [evidence(id, job, { provenance: { ...provenance, reviewerFamilies: ["gpt"] } }), "same-family-review"],
      [evidence(id, job, { provenance: { ...provenance, authorProvider: "missing" } }), "unknown-driver"],
      [evidence(id, job, { provenance: { ...provenance, authorFamily: "claude", reviewerFamilies: ["gpt"] } }), "unknown-author-family"],
      [evidence(id, job, { provenance: { ...provenance, reviewedHead: body.baseCommit } }), "manifest-rejected"],
      [evidence(id, job, { resultTree: "f".repeat(40) }), "manifest-rejected"],
    ] as const;
    for (const [event, code] of rejected) {
      const response = await api(events, "owner", { event });
      assert.equal(response.status, 409);
      assert.equal(response.body.code, code);
    }
    const changed = { ...valid, manifest: { ...valid.manifest, changedPaths: ["checks/verify"] } };
    assert.equal((await api(events, "owner", { event: changed })).status, 400);
    assert.equal((await api(events, "owner", { event: tick, signals: { halted: false } })).status, 400);
    assert.deepEqual((await api(path)).body, pending.body.swarm);
    reviewed = { requestId: randomUUID(), event: valid };
    const approved = await api(events, "owner", reviewed);
    assert.equal(approved.status, 200);
    promotion = approved.body;
    assert.deepEqual(promotion.swarm.topology.promoted, [valid.manifest]);
    assert.equal(promotion.actions[0].kind, "promote");
    assert.equal(launch(promotion.actions).baseCommit, valid.manifest.resultCommit);
    assert.deepEqual((await api(events, "owner", captured)).body, pending.body);
    const conflict = await api(events, "owner", { ...captured, event: tick });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "request-conflict");
    assert.deepEqual((await api("/swarms", "owner", body)).body.swarm, promotion.swarm);
    const readResult = await api(dagPath + "/events", "owner", { event: result(reader) });
    assert.equal(readResult.body.actions[0].kind, "verify");
    const readEvidence = await api(dagPath + "/events", "owner", { event: evidence(dag.requestId, reader) });
    assert.deepEqual(readEvidence.body.actions, [{ kind: "join", mode: "all", laneIds: ["inspect"] }]);
    const joined = await api(dagPath + "/events", "owner", { event: { kind: "joined", laneIds: ["inspect"], baseCommit: dag.baseCommit } });
    const writer = launch(joined.body.actions);
    assert.equal(writer.role, "writer");
    await api(dagPath + "/events", "owner", { event: result(writer) });
    const complete = await api(dagPath + "/events", "owner", { event: evidence(dag.requestId, writer) });
    assert.equal(complete.body.swarm.topology.status, "complete");
    assert.equal((await api(dagPath + "/pause", "owner", control)).status, 409);
    const paused = await api(path + "/pause", "owner", control);
    assert.equal(paused.status, 200);
    saved = paused.body;
    assert.equal(saved.swarm.operatorPaused, true);
    assert.equal(saved.swarm.topology.status, "paused");
  } finally {
    await first.close();
  }

  const second = await start();
  try {
    const { api } = second;
    assert.deepEqual((await api(path, "viewer")).body, saved.swarm);
    assert.equal((await api(dagPath)).body.topology.status, "complete");
    assert.deepEqual((await api(events, "owner", reviewed)).body, promotion);
    assert.deepEqual((await api(path + "/pause", "owner", control)).body, saved);
    assert.deepEqual((await api(events, "owner", { event: tick })).body.actions, [{ kind: "pause", reason: "operator-paused" }]);
    const blocked = await api(events, "owner", { event: result(launch(promotion.actions)) });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "swarm-paused");
    const resumed = await api(path + "/resume", "owner", { requestId: randomUUID() });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.swarm.topology.status, "active");
    assert.ok(!resumed.body.swarm.operatorPaused);
    const stop = { requestId: randomUUID() };
    const stopped = await api(path + "/stop", "owner", stop);
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.swarm.topology.status, "stopped");
    assert.deepEqual((await api(path + "/stop", "owner", stop)).body, stopped.body);
    assert.equal((await api(path + "/resume", "owner", { requestId: randomUUID() })).status, 409);
    assert.deepEqual((await api(path)).body, stopped.body.swarm);
  } finally {
    await second.close();
  }
});
