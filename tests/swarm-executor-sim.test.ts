import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { LaunchHeldError } from "../packages/host/src/host-load.js";
import { ProviderRegistry, type HostDriverVerifier } from "../packages/host/src/provider-registry.js";
import { SwarmExecutor, type SwarmExecutorManager } from "../packages/host/src/swarm-executor.js";
import type { ArtifactManifest } from "../packages/host/src/swarm-manifest.js";
import { createArtifactManifest } from "../packages/host/src/swarm-manifest.js";
import {
  formatOracleCommand, SwarmRunService, swarmEnvironmentDigest, type CreateSwarm, type SwarmRunView, type SwarmServiceOptions,
} from "../packages/host/src/swarm-service.js";
import { teamGitArgs, teamGitEnvironment, TeamError } from "../packages/host/src/team-workspace.js";
import type { Config, Event, WorkerState } from "../packages/host/src/types.js";
import { unseal } from "../packages/host/src/vault.js";
import { waitFor } from "./helpers.js";
import { rand } from "./outcome-sim-script.js";

const seed = Number(process.env.SWARM_EXECUTOR_SIM_SEED ?? 351947);
const projectId = "rehearsal";
const certifier: HostDriverVerifier = driver => driver.id === "critic"
  ? { defaultFamily: "claude", supportsAutoMergeReview: true, readOnlySandboxVerified: true }
  : driver.id === "builder" ? { defaultFamily: "gpt" } : undefined;
const git = (cwd: string, ...args: string[]) => execFileSync("git", teamGitArgs(cwd, args), {
  cwd, env: teamGitEnvironment(), encoding: "utf8",
}).trim();
const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];

const oracle = String.raw`
const fs = require("node:fs");
const log = process.argv[2];
const score = Number(fs.readFileSync("src/score", "utf8"));
fs.appendFileSync(log, String(score) + "\n");
function report() {
  if (fs.existsSync(log + ".hold")) return setTimeout(report, 10);
  console.log("infinite-metric score " + score);
  if (fs.existsSync(log + ".fail")) process.exitCode = 4;
}
report();
`;

function repository(root: string) {
  const path = join(root, "project");
  const log = join(root, "oracle-log");
  mkdirSync(join(path, "src"), { recursive: true });
  writeFileSync(join(path, "oracle.cjs"), oracle, { mode: 0o644 });
  writeFileSync(join(path, "src", "score"), "0");
  writeFileSync(join(path, "outside"), "protected");
  git(path, "init", "-q");
  git(path, "add", "-A");
  git(path, "commit", "-qm", "Initial score");
  const baseCommit = git(path, "rev-parse", "HEAD");
  const pin = { path: "oracle.cjs", blob: git(path, "rev-parse", "HEAD:oracle.cjs"), mode: "100644" };
  const check = { command: "node", args: ["oracle.cjs", log] };
  const project = { id: projectId, name: "Rehearsal", path, team: { checks: [check] } };
  const customDrivers: Config["customDrivers"] = {
    builder: { command: "node", args: [], executionClass: "structured-headless", model: "builder-v1" },
    critic: { command: "node", args: [], executionClass: "structured-headless", model: "critic-v1" },
  };
  const request = (prompt: string): CreateSwarm => ({
    requestId: randomUUID(), title: "Improve the score", projectId, baseCommit, plan: { kind: "solo" },
    objective: { metric: "score", direction: "maximize" },
    expected: { authorityDigest: "a".repeat(64), oracleCommand: formatOracleCommand(check), expectedPins: [pin],
      expectedEnvironmentDigest: swarmEnvironmentDigest(check), allowedPaths: ["src"], requireCrossFamilyReview: true },
    execution: { mode: "host-managed", prompt, provider: "builder", reviewer: { provider: "critic" } },
  });
  return { root, project, log, customDrivers, baseCommit, pin, check, request };
}

type Observation = {
  current: SwarmRunView;
  disk: SwarmRunView;
  active: string[];
  bindings: string[];
  launches: number;
  expectedLaunches: number;
  held: boolean;
  oracleStarts: number;
  expectedChecks: number;
  approvedHeads: string[];
  terminal: boolean;
  workspace: boolean;
  execLedger: boolean;
  bundleWinner?: string;
};

const invariants = {
  "duplicate actions and restarts do not relaunch a live lane": (s: Observation) => assert.equal(s.launches, s.expectedLaunches),
  "live sessions have sealed bindings": (s: Observation) => assert.ok(s.active.every(id => s.bindings.includes(id))),
  "a hold or stop leaves no active provider": (s: Observation) => {
    if (s.held || s.terminal) assert.equal(s.active.length, 0);
  },
  "only intact scoped candidates reach the oracle": (s: Observation) => assert.equal(s.oracleStarts, s.expectedChecks),
  "only reviewed heads promote": (s: Observation) => {
    assert.deepEqual(s.current.topology.promoted.map(m => m.resultCommit), s.approvedHeads);
    for (const m of s.current.topology.promoted) {
      assert.equal(m.provenance.reviewedHead, m.resultCommit);
      assert.deepEqual(m.provenance.reviewerFamilies, ["claude"]);
      assert.equal(m.verification.status, "passed");
      assert.equal(m.verification.reviewStatus, "passed");
    }
  },
  "completed runs preserve their promoted bundle and release workspaces": (s: Observation) => {
    if (!s.terminal) return;
    assert.equal(s.workspace, false);
    assert.equal(s.execLedger, false);
    if (s.current.topology.promoted.length > 0) {
      assert.equal(s.bundleWinner, s.current.topology.promoted.at(-1)?.resultCommit);
    }
  },
  "restart retains the published topology": (s: Observation) => assert.deepEqual(s.current, s.disk),
};

type Invariant = keyof typeof invariants;
type BehavioralMutant =
  | "relaunch-live-lane"
  | "unrecorded-session"
  | "skip-hold-stop"
  | "skip-pin-gate"
  | "promote-unreviewed"
  | "skip-terminal-retire"
  | "orphan-capacity-refusal";

const mutantInvariant: Record<BehavioralMutant, Invariant | "capacity-retry"> = {
  "relaunch-live-lane": "duplicate actions and restarts do not relaunch a live lane",
  "unrecorded-session": "live sessions have sealed bindings",
  "skip-hold-stop": "a hold or stop leaves no active provider",
  "skip-pin-gate": "only intact scoped candidates reach the oracle",
  "promote-unreviewed": "only reviewed heads promote",
  "skip-terminal-retire": "completed runs preserve their promoted bundle and release workspaces",
  "orphan-capacity-refusal": "capacity-retry",
};

async function runSimulation(t: TestContext, mutant?: BehavioralMutant) {
  const random = rand(seed);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "swarm-sim-")));
  const f = repository(root);
  const key = randomBytes(32);
  const config: SwarmServiceOptions["config"] = {
    stateDir: join(root, "state"), projects: [f.project], maxSessions: 4, customDrivers: f.customDrivers,
    teams: { workspaceDir: join(root, "teams") },
  };
  const providers = new ProviderRegistry(f.customDrivers, certifier);
  const sessions = new Map<string, { state: WorkerState; cwd: string; events: Event[] }>();
  const active = () => [...sessions].filter(([, item]) => item.state.status === "running").map(([id]) => id);
  let id = "", halt = false, fuse = false, reject = false, launches = 0, slots = 4;
  let nextLaneRefusal: Error | undefined;
  let nextReviewRefusal: Error | undefined;
  let nextTransientTickError = false;
  let nextTransientResultError = false;
  let dropVerifiedCount = 0;
  let lastVerifiedManifest: ArtifactManifest | undefined;
  const approvedHeads: string[] = [];
  const workspace = () => join(root, "teams", "swarms", id);
  const ledgerFile = () => join(config.stateDir, "swarms", id + ".exec.sealed");
  const bundleFile = () => join(config.stateDir, "swarms", id + ".bundle");
  const ledger = () => {
    const file = ledgerFile();
    return existsSync(file) ? Object.values(unseal<Record<string, { sessionId: string; cwd: string }>>(
      key, "swarm-exec:" + id, readFileSync(file, "utf8"))) : [];
  };
  const readBundleWinner = () => {
    const file = bundleFile();
    if (!existsSync(file)) return undefined;
    const output = git(f.project.path, "ls-remote", file, "refs/swarm/winner");
    return output ? output.split(/\s+/)[0] : undefined;
  };
  const manager: SwarmExecutorManager = {
    async createSwarmSession(request, cwd) {
      const { requestId: sessionId, provider, title, prompt } = request;
      if (provider === "builder" && nextLaneRefusal) {
        const error = nextLaneRefusal;
        nextLaneRefusal = undefined;
        throw error;
      }
      if (provider === "critic" && nextReviewRefusal) {
        const error = nextReviewRefusal;
        nextReviewRefusal = undefined;
        throw error;
      }
      const createdAt = new Date().toISOString();
      const state: WorkerState = { status: "running", seq: 0, screen: "", attention: initialAttention(createdAt, false) };
      const events: Event[] = [];
      const model = provider === "builder" ? "builder-v1" : "critic-v1";
      if (provider === "builder") {
        assert.ok(ledger().some(binding => binding.sessionId === sessionId && binding.cwd === cwd));
        launches++;
        if (mutant === "unrecorded-session") {
          sessions.set(randomUUID(), { state: { ...state }, cwd, events: [] });
        }
      } else {
        const reviewedHead = git(cwd, "rev-parse", "HEAD");
        const nonce = /nonce="([a-f0-9]{32})"/.exec(prompt)?.[1] ?? "";
        const approve = !reject;
        if (approve && !approvedHeads.includes(reviewedHead)) approvedHeads.push(reviewedHead);
        const text = JSON.stringify({ type: "swarm-review", verdict: approve ? "approved" : "rejected", reviewedHead, nonce });
        events.push({ type: "message", at: createdAt, seq: 1, data: { id: "m1", role: "assistant", text } });
        state.status = "exited";
        state.exitCode = 0;
      }
      sessions.set(sessionId, { state, cwd, events });
      return { id: sessionId, provider, model, projectId, contextVersion: 0, context: "", title, initialPrompt: prompt, createdAt, cwd, ...state };
    },
    async state(sessionId) {
      return sessions.get(sessionId)?.state ?? {
        status: "unavailable", seq: 0, screen: "", attention: initialAttention(new Date().toISOString(), false),
      };
    },
    async stopSwarmSession(sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) return { status: "unavailable", seq: 0, screen: "", attention: initialAttention(new Date().toISOString(), false) };
      if (mutant === "skip-hold-stop") return entry.state;
      entry.state.status = "exited";
      entry.state.exitCode = 1;
      return entry.state;
    },
    events(sessionId, after) {
      const list = sessions.get(sessionId)?.events ?? [];
      return { events: list.slice(after, after + 1), more: list.length > after + 1, cursor: after + 1 };
    },
  };
  let service!: SwarmRunService, executor!: SwarmExecutor;
  async function restart() {
    await executor?.close();
    await service?.close();
    service = new SwarmRunService({
      config, key, providers, manager: { freeSessionSlots: async () => Math.max(0, slots - active().length) },
      pendingSlots: () => executor?.pendingSlots() ?? 0,
      halt: { check: () => halt ? { state: "halted", scope: "host", haltId: "hold", at: 1 } : { state: "clear" } },
      fuse: { check: () => fuse ? { state: "open", scope: "host", cause: "launch-rate", ownerClose: true } : { state: "closed" } },
      onTransition: ({ runId, view, actions }) => {
        if (mutant === "skip-terminal-retire" && (view.topology.status === "complete" || view.topology.status === "stopped")) return;
        let dispatched = view;
        if (mutant === "skip-pin-gate" && actions.some(a => a.kind === "verify")) {
          dispatched = structuredClone(view);
          dispatched.topology.expected.expectedPins = [{
            path: "outside", blob: git(f.project.path, "rev-parse", "HEAD:outside"), mode: "100644",
          }];
          dispatched.topology.expected.allowedPaths = ["."];
        }
        executor.handleActions(runId, dispatched, actions);
        if (view.topology.status === "active") executor.handleActions(runId, dispatched, actions);
      },
    });
    const hostSwarms = {
      get: (runId: string) => service.get(runId),
      hostManagedIds: () => service.hostManagedIds(),
      applyHostEvent: (runId: string, input: Parameters<SwarmRunService["applyHostEvent"]>[1]) => {
        if (input.event.kind === "tick" && nextTransientTickError) {
          nextTransientTickError = false;
          return Promise.reject(new TeamError(503, "write-failed", "Transient tick write failure"));
        }
        if (input.event.kind === "result" && nextTransientResultError) {
          nextTransientResultError = false;
          return Promise.reject(new TeamError(503, "write-failed", "Transient result write failure"));
        }
        if (input.event.kind === "verified") {
          if (dropVerifiedCount > 0) {
            dropVerifiedCount--;
            return Promise.reject(new TeamError(503, "write-failed", "Exhausted verified write failure"));
          }
          lastVerifiedManifest = input.event.manifest;
          if (mutant === "promote-unreviewed" && input.event.manifest.verification.status === "failed") {
            const { digest: _digest, ...rest } = input.event.manifest;
            const forged = createArtifactManifest({
              ...rest,
              verification: { ...rest.verification, status: "passed", exitCode: 0, reviewStatus: "passed" },
              provenance: { ...rest.provenance, reviewerFamilies: ["claude"], reviewedHead: rest.resultCommit },
            });
            return service.applyHostEvent(runId, { ...input, event: { ...input.event, manifest: forged } });
          }
        }
        return service.applyHostEvent(runId, input);
      },
      reconcileRestart: (runId: string, input: Parameters<SwarmRunService["reconcileRestart"]>[1]) =>
        service.reconcileRestart(runId, mutant === "relaunch-live-lane" ? { ...input, running: [] } : input),
      requeueAssignment: (runId: string, reqId: string, assignmentId: string) =>
        mutant === "orphan-capacity-refusal"
          ? service.applyHostEvent(runId, { event: { kind: "tick" } })
          : service.requeueAssignment(runId, reqId, assignmentId),
      stop: (runId: string, reqId: string) => service.stop(runId, reqId),
    };
    executor = new SwarmExecutor({ config, key, swarms: hostSwarms, providers, manager, pollIntervalMs: 10, tickIntervalMs: 40 });
    await executor.start();
    assert.deepEqual(service.unreadable(), []);
  }
  t.after(async () => {
    await executor?.close();
    await service?.close();
    rmSync(root, { recursive: true, force: true });
  });
  await restart();
  let expectedLaunches = 0, expectedChecks = 0, logOffset = 0, held = false, terminal = false;
  const observe = () => {
    const saved = unseal<{ view: SwarmRunView }>(key, "swarm:" + id, readFileSync(join(config.stateDir, "swarms", id + ".sealed"), "utf8"));
    const snapshot: Observation = {
      current: JSON.parse(JSON.stringify(service.get(id))), disk: saved.view, active: active(),
      bindings: ledger().map(item => item.sessionId), launches, expectedLaunches, held,
      oracleStarts: lines(f.log).length - logOffset, expectedChecks, approvedHeads: [...approvedHeads],
      terminal, workspace: existsSync(workspace()), execLedger: existsSync(ledgerFile()),
      bundleWinner: terminal ? readBundleWinner() : undefined,
    };
    for (const name of Object.keys(invariants) as Invariant[]) {
      try { invariants[name](snapshot); }
      catch (error) { throw new Error(name + " with seed " + seed, { cause: error }); }
    }
  };
  const live = async () => {
    await waitFor(async () => active(), ids => ids.length >= 1, 2000);
    observe();
    return sessions.get(active()[0])!;
  };
  const holds = ["pause", "halt", "fuse", "restart"] as const;
  const allFaults = [
    "restart-verify", "pin", "scope", "reject", "stop", "crash-during-stop", "exit-during-restart",
    "lane-load-retry", "review-limit-retry", "transient-fuse-retry", "transient-write-retry", "orphan-verified-recovery",
    "valid", "exit", "lost-launch", "drift",
  ] as const;
  const cases: readonly (typeof allFaults)[number][] = mutant === "skip-pin-gate" ? ["pin"]
    : mutant === "promote-unreviewed" ? ["reject"]
    : mutant === "orphan-capacity-refusal" ? ["transient-fuse-retry"]
    : mutant ? ["valid"]
    : [...allFaults, ...Array.from({ length: 4 }, () => random.pick(allFaults))];

  for (const [index, fault] of cases.entries()) {
    const request = f.request("Exercise recovery");
    if (mutant === "skip-pin-gate") request.expected.allowedPaths = ["."];
    id = request.requestId;
    reject = fault === "reject";
    lastVerifiedManifest = undefined;
    approvedHeads.length = 0;
    expectedChecks = 0;
    logOffset = lines(f.log).length;
    terminal = false;
    nextLaneRefusal = fault === "lane-load-retry"
      ? new LaunchHeldError({ reason: "memory", availableMemoryGiB: 0.2, minAvailableMemoryGiB: 1, loadPerCpu: 0.1, maxLoadPerCpu: 2 })
      : fault === "transient-fuse-retry"
        ? new TeamError(409, "fuse-open", "Transient fuse refusal")
        : undefined;
    nextReviewRefusal = fault === "review-limit-retry"
      ? Object.assign(new Error("The configured session limit has been reached"), { code: "session-limit" })
      : undefined;
    nextTransientTickError = fault === "transient-write-retry";
    nextTransientResultError = fault === "transient-write-retry";
    dropVerifiedCount = fault === "orphan-verified-recovery" ? 4 : 0;
    slots = 0;
    await service.create(request);
    observe();
    slots = 4;
    expectedLaunches++;
    if (mutant === "orphan-capacity-refusal") {
      try {
        await waitFor(async () => active(), ids => ids.length === 1, 500);
      } catch {
        throw new Error("capacity-retry: lane orphaned after transient refusal with seed " + seed);
      }
    }
    await live();
    const operations: readonly (typeof holds)[number][] = mutant === "relaunch-live-lane" ? ["restart"]
      : mutant === "skip-hold-stop" ? ["pause"]
      : mutant || fault === "crash-during-stop" || fault === "exit-during-restart" ? []
      : [holds[index % holds.length], ...Array.from({ length: random.int(0, 2) }, () => random.pick(holds))];
    for (const operation of operations) {
      if (operation === "restart") {
        const original = active();
        await restart();
        if (mutant === "relaunch-live-lane") await waitFor(async () => launches, count => count > expectedLaunches);
        else assert.deepEqual(active(), original);
        observe();
        continue;
      }
      halt = operation === "halt";
      fuse = operation === "fuse";
      if (operation === "pause") await service.pause(id, randomUUID());
      else await service.step(id, { event: { kind: "tick" } });
      if (mutant !== "skip-hold-stop") await waitFor(async () => active(), ids => !ids.length);
      held = true;
      assert.equal(service.get(id).topology.status, "paused");
      observe();
      if (random.chance(0.5)) {
        await restart();
        observe();
      }
      await service.step(id, { event: { kind: "tick" } });
      observe();
      halt = fuse = held = false;
      expectedLaunches++;
      if (operation === "pause") await service.resume(id, randomUUID());
      await live();
    }
    if (fault === "lost-launch") {
      const [lost] = active();
      await executor.close();
      sessions.delete(lost);
      observe();
      expectedLaunches++;
      await restart();
      await live();
      assert.notEqual(active()[0], lost);
    }
    const lane = await live();
    if (fault === "crash-during-stop") {
      await executor.close();
      assert.equal(active().length, 1);
      await service.stop(id, randomUUID());
      await restart();
      terminal = true;
      assert.deepEqual(active(), []);
      assert.equal(existsSync(workspace()), false);
      assert.equal(existsSync(ledgerFile()), false);
      observe();
      continue;
    }
    if (fault === "exit-during-restart") {
      await executor.close();
      writeFileSync(join(lane.cwd, "src", "score"), "1");
      lane.state.exitCode = 0;
      lane.state.status = "exited";
      expectedChecks++;
      await restart();
      await waitFor(async () => service.hostManagedIds(), ids => !ids.length);
      await waitFor(async () => existsSync(workspace()), exists => !exists);
      await waitFor(async () => existsSync(ledgerFile()), exists => !exists);
      terminal = true;
      assert.equal(service.get(id).topology.status, "complete");
      assert.equal(launches, expectedLaunches);
      observe();
      continue;
    }
    if (fault === "stop") await service.stop(id, randomUUID());
    else {
      if (fault === "pin") writeFileSync(join(lane.cwd, "oracle.cjs"), oracle + "\n");
      else if (fault === "scope") writeFileSync(join(lane.cwd, "outside"), "invalid");
      else writeFileSync(join(lane.cwd, "src", "score"), "1");
      if (fault === "drift") f.project.team.checks[0].args.push("changed");
      const valid = fault !== "pin" && fault !== "scope" && fault !== "exit" && fault !== "drift";
      if (valid) writeFileSync(f.log + ".hold", "");
      lane.state.exitCode = fault === "exit" ? 1 : 0;
      lane.state.status = "exited";
      observe();
      if (valid) {
        const verifying = async () => {
          expectedChecks++;
          await waitFor(async () => lines(f.log).length, count => count === logOffset + expectedChecks);
          assert.equal(service.get(id).topology.lanes[0].phase, "verifying");
          assert.deepEqual(service.get(id).topology.promoted, []);
          observe();
        };
        await verifying();
        if (fault === "restart-verify" || (!mutant && random.chance(0.3))) {
          await restart();
          await verifying();
        }
        rmSync(f.log + ".hold");
      }
    }
    await waitFor(async () => service.hostManagedIds(), ids => !ids.length);
    if (mutant !== "skip-terminal-retire") {
      await waitFor(async () => existsSync(workspace()), exists => !exists);
      await waitFor(async () => existsSync(ledgerFile()), exists => !exists);
    }
    terminal = true;
    if (fault === "drift") f.project.team.checks[0].args.pop();
    const success = fault === "valid" || fault === "restart-verify" || fault === "lost-launch"
      || fault === "lane-load-retry" || fault === "review-limit-retry" || fault === "transient-fuse-retry"
      || fault === "transient-write-retry" || fault === "orphan-verified-recovery";
    if (!mutant) {
      assert.equal(service.get(id).topology.status, success ? "complete" : "stopped", fault);
      if (fault === "reject") {
        assert.equal(lastVerifiedManifest?.verification.exitCode, 0);
        assert.equal(lastVerifiedManifest?.verification.status, "failed");
        assert.equal(lastVerifiedManifest?.verification.reviewStatus, "failed");
      }
    }
    observe();
    await restart();
    observe();
  }
  assert.deepEqual(readdirSync(join(root, "teams", "swarms")), []);
}

test("sealed executor recovery preserves bundles, bindings, holds, retries and verification evidence", { timeout: 180_000 }, async t => {
  t.diagnostic("SWARM_EXECUTOR_SIM_SEED=" + seed);
  assert.ok(Number.isSafeInteger(seed));
  await runSimulation(t);
  for (const mutant of Object.keys(mutantInvariant) as BehavioralMutant[]) {
    await assert.rejects(runSimulation(t, mutant), new RegExp(mutantInvariant[mutant]), mutant);
  }
});
