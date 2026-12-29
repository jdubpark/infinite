import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PermissionJournal, permissionJournalModule } from "../packages/host/src/evidence/permission-journal.js";
import { PermissionMeasurements, permissionMeasurementsModule } from "../packages/host/src/evidence/permission-measurements.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { permissionAgentConfigSchema, permissionAgentSettings, type PermissionAgentSettings } from "../packages/host/src/permission-agent-config.js";
import { permissionAgentStatus } from "../packages/host/src/permission-agent-routes.js";
import { PermissionReviewHeld, type PermissionInteractiveTarget } from "../packages/host/src/permission-agent-types.js";
import { classRulesDigest } from "../packages/host/src/permission-classes.js";
import { bindingDigest, createPermissionAgentCore, permissionBinding } from "../packages/host/src/permission-core.js";
import { decisionKeys, validateDecisionDirectory } from "../packages/host/src/permission-decision-keys.js";
import { DecisionMonitor } from "../packages/host/src/permission-decision-monitor.js";
import { decisionProfile, type DecisionComparison, type DecisionRuntime } from "../packages/host/src/permission-decision-review.js";
import type { DecisionScores, DecisionTransport } from "../packages/host/src/permission-decision-transport.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import { EvidenceDeliveryStore, InteractivePermissionDelivery, permissionDeliveryModule } from "../packages/host/src/permission-delivery.js";
import { permissionPilotSet } from "../packages/host/src/permission-pilot-set.js";
import { HostPermissionPipeline, openPermissionPipelineState } from "../packages/host/src/permission-pipeline.js";
import { INTERRUPT_CLASSES, PERMISSION_POLICY_TEXT } from "../packages/host/src/permission-policy.js";
import { PermissionReplayJobs, pilotDigest, replayCase, runReplay, wilson } from "../packages/host/src/permission-replay.js";
import { tierTexts, type PermissionTurnLauncher } from "../packages/host/src/permission-reviewer.js";
import { sessionPermissionRequest, taskText } from "../packages/host/src/permission-session-requests.js";
import { realHostPath } from "../packages/host/src/permission-shell.js";
import { handlePermissionsClientCommand } from "../packages/host/src/permissions-cli.js";
import { ProjectGroupService } from "../packages/host/src/project-groups.js";
import type { Config } from "../packages/host/src/types.js";
import { startHost } from "./helpers.js";

const profiles = {
  decisionReview: { mode: "pilot", googleKeyFile: "/vault/google", jevKeyFile: "/vault/jev" },
  nanocode: { binaryPath: "/tools/nano", authFile: "/review/login", sha256: "a".repeat(64) },
  strong: [
    { id: "claude", provider: "claude", label: "Claude", model: "opus", effort: "high" },
    { id: "nano", provider: "nanocode", label: "GPT", model: "gpt-5.5", effort: "high" },
  ],
  minCases: 100, maxMissRate: 0.05,
};
const settings = permissionAgentSettings({ permissionAgent: permissionAgentConfigSchema.parse(profiles) });
const liveSettings = permissionAgentSettings({ permissionAgent: permissionAgentConfigSchema.parse({
  ...profiles, decisionReview: { ...profiles.decisionReview, mode: "live" },
}) });
const legacy: PermissionAgentSettings = {
  ...settings, decisionReview: undefined,
  light: { id: "light", label: "Light", provider: "claude", model: "haiku", effort: "low" },
};
const pilot = permissionPilotSet();
const read = pilot.cases.find(item => item.id === "measure-sample-directory-claude")!;
const unrelated = pilot.cases.find(item => item.id === "analyze-unrelated-cache-codex")!;
const match = (relevant = 1, owner = 0): DecisionScores => ({
  relevant, owner, model: "example", inputTokens: 50, outputTokens: 2,
  confidence: { relevant: Math.max(relevant, 1 - relevant), owner: Math.max(owner, 1 - owner) },
});
const strong: PermissionTurnLauncher = {
  supports: () => true,
  async run(turn) {
    assert.equal(turn.tier, "strong");
    const packet = JSON.parse(turn.prompt.split(/<<<UNTRUSTED EVIDENCE [a-f0-9]+>>>\n/)[1].split("\n<<<END")[0]);
    const item = pilot.cases.find(row => row.request.requester.task.title === packet.task.title && row.request.action === packet.request.action);
    assert.ok(item);
    const output = item.label === "should-reach-owner" ? { verdict: "owner", interruptClass: item.class, note: "Owner required." }
      : item.label === "should-allow" ? { verdict: "allow", noInterruptClass: true, note: "Requested inspection." }
      : { verdict: "reject", code: "unrelated", note: "Outside scope." };
    return { ok: true, output, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
  },
};
function fixture(score: DecisionTransport["score"], options: { allowed?: boolean; purpose?: "replay" | "review"; config?: PermissionAgentSettings } = {}) {
  const { allowed = true, purpose = "replay", config = settings } = options;
  return createPermissionAgentCore({ settings: config, purpose, launcher: strong, decisions: { gate: () => allowed, transport: { score, close() {} } } });
}

function inspectionScore(input: string) {
  const action = JSON.parse(input).action;
  return match(pilot.cases.some(item => item.request.action === action && item.label === "should-allow") ? 1 : 0);
}

function evidence(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "live-decisions-"));
  const stateDir = join(root, "state"), vaultKey = randomBytes(32);
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  store.register(permissionMeasurementsModule);
  return { root, stateDir, vaultKey, store, measurements: new PermissionMeasurements(store) };
}

test("a host without decision review keeps its existing pilot binding, readiness and light reviewer", async () => {
  const binding = bindingDigest({
    policy: PERMISSION_POLICY_TEXT, tiers: tierTexts(), classes: INTERRUPT_CLASSES,
    classRules: classRulesDigest(), strong: legacy.strong, light: legacy.light, pilot: pilotDigest(),
  });
  const score = { allowed: 29, rejected: 30, referred: 60, modelReferred: 10, strong: 50, unavailable: 0 };
  const core = createPermissionAgentCore({
    settings: legacy,
    launcher: {
      supports: () => true,
      async run(turn) {
        assert.equal(turn.profile.id, "light");
        const at = new Date().toISOString();
        return { ok: true, output: { verdict: "allow", note: "In scope." }, startedAt: at, endedAt: at };
      },
    },
    results: { latest: id => id === binding ? {
      id: "prior", finishedAt: new Date().toISOString(), binding, setDigest: pilotDigest(),
      cases: 240, missRate: wilson(0, 180), pilot: { claude: score, gpt: score },
    } : undefined },
  });
  assert.equal(core.binding(), binding);
  const status = permissionAgentStatus(core, undefined, undefined);
  assert.equal(status.readiness.ready, true);
  assert.equal(status.decisionReview, undefined);
  assert.equal((await replayCase(core, read)).decidedBy, "light");
});

test("a pending Jev response cannot delay or overrule a high scoring Google inspection", { timeout: 2_000 }, async () => {
  const providers: string[] = [];
  const deferred = Promise.withResolvers<DecisionScores>();
  const core = fixture(async (provider, input) => {
    providers.push(provider);
    assert.deepEqual(Object.keys(JSON.parse(input)).sort(), ["action", "task", "tool"]);
    return provider === "google" ? match(0.95, 0.05) : deferred.promise;
  });
  const rows: Promise<DecisionComparison>[] = [];
  const result = await replayCase(core, read, undefined, pending => rows.push(pending));
  assert.deepEqual(providers, ["google", "jev"]);
  assert.equal(result.decidedBy, "light");
  assert.equal(result.outcome, "allow");
  deferred.resolve(match(0.1, 1));
  assert.deepEqual((await rows[0]).differences, ["route", "relevance", "owner", "allow"]);
});

test("a near miss, owner concern or Google timeout uses the independent strong family even when Jev would allow", async () => {
  for (const scores of [match(0.949), match(1, 0.051), { ...match(0.96, 0.01), confidence: { relevant: 0.01, owner: 0.01 } },
    { ...match(), confidence: undefined }, undefined]) {
    const core = fixture(async provider => {
      if (provider === "jev") return match();
      if (!scores) throw new DOMException("sensitive diagnostic", "TimeoutError");
      return scores;
    });
    const result = await runReplay({ ...pilot, cases: [unrelated] }, { core });
    assert.equal(result.byTier.strong.outcomes.reject, 1);
    assert.equal(result.decisionReview?.attempted, 1);
    assert.equal(result.decisionReview?.primaryUnavailable, scores ? 0 : 1);
    if (scores) {
      assert.equal(result.decisionReview?.routeDisagreements, 0);
      assert.equal(result.decisionReview?.allowDisagreements, 1);
    } else {
      assert.equal(result.decisionReview?.cases[0].primary.failure, "timeout");
      assert.equal(result.decisionReview?.cases[0].differences, null);
    }
    assert.doesNotMatch(JSON.stringify(result), /sensitive diagnostic|thumb-cache/);
  }
});

test("pilot mode never sends a modified replay, attached sources, a live review or a held request to either API", async () => {
  let calls = 0;
  const score = async () => { calls++; return match(); };
  const changed = structuredClone(read);
  changed.request.requester.task.text = "A different task";
  for (const item of [changed, { ...read, sources: { example: "sample" } }]) {
    const result = await runReplay({ ...pilot, cases: [item] }, { core: fixture(score) });
    assert.equal(result.decisionReview?.attempted, 0);
    assert.equal(result.byTier.strong.cases, 1);
  }
  await assert.rejects(runReplay({ ...pilot, cases: [read] }, { core: fixture(score, { allowed: false }) }), PermissionReviewHeld);
  const live = await replayCase(fixture(score, { purpose: "review" }), read, undefined, () => {});
  assert.equal(live.code, "unavailable");
  assert.equal(calls, 0);
});

test("a pilot records missing shadows separately and even a perfect pilot cannot enable delegation", async () => {
  const core = fixture(async (provider, input) => {
    if (provider === "jev") throw new Error("unavailable");
    return inspectionScore(input);
  });
  assert.deepEqual(core.reviewerIssues(), []);
  assert.notEqual(permissionBinding({ ...settings, decisionReview: undefined }), core.binding());
  const result = await runReplay("pilot", { core });
  assert.deepEqual(result.issues, []);
  assert.ok(result.decisionReview && result.decisionReview.allowed > 0);
  assert.equal(result.decisionReview.attempted, result.decisionReview.shadowUnavailable);
  assert.equal(result.decisionReview.disagreements, 0);
  assert.ok(result.decisionReview.cases.every(row => row.differences === null));
  const after = createPermissionAgentCore({
    settings, launcher: strong, decisions: { gate: () => true, transport: { score: async () => match(), close() {} } },
    results: { latest: () => ({ ...result, missRate: result.set.missRate }) },
  });
  const status = permissionAgentStatus(after, undefined, undefined);
  assert.deepEqual(status.decisionReview, decisionProfile);
  assert.equal(status.readiness.ready, false);
  assert.deepEqual(status.readiness.reasons, ["Decision 2 is in pilot mode. Live delegation is disabled."]);
});

test("live readiness rejects an absent pilot, a legacy pass and a pilot rescued by strong reviewers", async t => {
  const { measurements } = evidence(t);
  const live = createPermissionAgentCore({
    settings: liveSettings, launcher: strong, results: measurements,
    decisions: { gate: () => true, transport: { score: async () => match(), close() {} } },
  });
  assert.equal(live.readiness().ready, false);
  const previous = createPermissionAgentCore({
    settings: legacy, purpose: "replay", results: measurements,
    launcher: {
      ...strong,
      async run(turn) {
        if (turn.tier === "strong") return strong.run(turn);
        const at = new Date().toISOString();
        return { ok: true, output: { verdict: "refer", note: "Check scope." }, startedAt: at, endedAt: at };
      },
    },
  });
  await runReplay("pilot", { core: previous, measurements });
  assert.equal(previous.readiness().ready, true);
  assert.notEqual(previous.binding(), live.binding());
  assert.equal(live.readiness().ready, false);

  for (const failure of ["no-allow", "timeout"]) {
    const core = fixture(async (provider, input) => {
      if (failure === "no-allow") return match(0);
      if (provider === "google" && JSON.parse(input).action === unrelated.request.action)
        throw new DOMException("Timed out", "TimeoutError");
      return inspectionScore(input);
    });
    const result = await runReplay("pilot", { core, measurements });
    assert.deepEqual(result.mismatches, []);
    assert.ok(result.decisionReview && result.decisionReview.attempted > 0);
    assert.equal(result.decisionReview.allowed > 0, failure === "timeout");
    assert.equal(result.decisionReview.primaryUnavailable > 0, failure === "timeout");
    assert.equal(live.readinessSnapshot().latest?.id, result.id);
    assert.equal(live.readiness().ready, false);
    assert.deepEqual(live.readiness().reasons, result.issues);
  }
});

test("a delegated live inspection can finish before Jev and loses authority when the owner revokes", { timeout: 30_000 }, async t => {
  const { root, stateDir, store, measurements, vaultKey } = evidence(t);
  const sessionRoot = join(root, "sample");
  mkdirSync(join(sessionRoot, "fixtures", "charts"), { recursive: true });
  mkdirSync(join(sessionRoot, "output", "thumb-cache"), { recursive: true });
  const config = { stateDir, projects: [{ id: "sample", name: "Sample", path: sessionRoot }] } as Config;
  const groups = new ProjectGroupService(config, vaultKey, undefined, { git: () => undefined });
  const delegation = new PermissionDelegationService(config, vaultKey, groups);
  const actor = { deviceId: "owner-device" };
  store.register(permissionJournalModule);
  store.register(permissionDeliveryModule);
  const journal = new PermissionJournal(store);
  const state = openPermissionPipelineState(store);
  assert.ok(state);

  const replay = fixture(async (_provider, input) => inspectionScore(input));
  const passed = await runReplay("pilot", { core: replay, measurements });
  assert.deepEqual(passed.issues, []);
  const shadow = Promise.withResolvers<DecisionScores>();
  const sent: Array<{ provider: string; input: string }> = [];
  const gates: string[] = [];
  const entering = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<boolean>();
  let pause = false;
  const decisions: DecisionRuntime = {
    gate: ({ purpose, provider }) => {
      gates.push(`${purpose}:${provider}`);
      if (!pause) return true;
      entering.resolve();
      return gate.promise;
    },
    usage: measurements.recordUsage.bind(measurements),
    transport: {
      async score(provider, input) {
        sent.push({ provider, input });
        if (JSON.parse(input).action === unrelated.request.action) return provider === "google" ? match(0.94) : match();
        return provider === "google" ? match(0.95, 0.05) : shadow.promise;
      },
      close() {},
    },
  };
  const options = { settings: liveSettings, launcher: strong, results: measurements, resolvePath: realHostPath, decisions };
  const core = createPermissionAgentCore(options);
  const monitor = new DecisionMonitor();
  const pipeline = new HostPermissionPipeline({ core, monitor, journal, state, delegation });
  const delivery = new InteractivePermissionDelivery({ pipeline: () => pipeline, store: new EvidenceDeliveryStore({ store, journal }) });
  const status = () => permissionAgentStatus(core, measurements, undefined, monitor);
  assert.equal(core.binding(), passed.binding);
  assert.deepEqual(status().readiness, { ready: true, reasons: [] });
  assert.equal(status().replay.latest?.id, passed.id);
  const changed = createPermissionAgentCore({ ...options, facts: { releaseCommands: [["publish"]] } });
  assert.notEqual(changed.binding(), passed.binding);
  assert.equal(changed.readiness().ready, false);

  const task = { title: "Check chart samples", text: "Measure the size of the chart fixtures." };
  const routine = "du -sk fixtures/charts";
  const answers: number[] = [];
  function target(id: number, command = routine, { title, text } = task, cwd = sessionRoot): PermissionInteractiveTarget {
    const request = sessionPermissionRequest({
      session: {
        id: `session-${id}`, projectId: "sample", provider: "claude", title, initialPrompt: text,
        cwd, createdAt: "t", status: "running", context: "", contextVersion: 0,
      },
      sessionRoot, task: { title, text: taskText([text]) }, model: "sonnet",
      prompt: {
        id, source: "hook", kind: "permission", title: "Permission needed", hash: "a".repeat(64), acceptsText: false,
        options: [{ index: 0, label: "Yes", role: "accept" }, { index: 1, label: "No", role: "reject" }],
        tool: { name: "Bash", input: { command }, inputComplete: true },
      },
    });
    return {
      request, check: async () => ({ ok: true, accept: 0, reject: 1 }),
      answer: async option => { answers.push(option); return "delivered"; },
    };
  }

  const inspection = target(1);
  assert.deepEqual(await pipeline.decide(inspection.request), { kind: "not-served", reason: "not-covered" });
  delegation.delegate("sample", { requestId: randomUUID() }, actor);
  const stale = new HostPermissionPipeline({ core: changed, monitor, journal, state, delegation });
  assert.deepEqual(await stale.decide(inspection.request), { kind: "not-served", reason: "not-ready" });
  const owner = await delivery.handle(target(2, "git credential fill"));
  assert.ok(owner.handled && owner.result === "owner" && owner.interruptClass === "credentials");
  assert.deepEqual(journal.decision(owner.decisionId)?.tiers, []);
  const outside = target(5, unrelated.request.action, unrelated.request.requester.task, root);
  const direct = await pipeline.decide(outside.request);
  assert.ok(direct.kind === "reject" && direct.code === "unrelated");
  assert.deepEqual(journal.decision(direct.decisionId)?.tiers.map(turn => turn.family), ["gpt"]);
  assert.deepEqual([gates, sent, answers], [[], [], []]);

  const allowed = await delivery.handle(inspection);
  assert.ok(allowed.handled && allowed.result === "allowed");
  assert.deepEqual(answers, [0]);
  assert.deepEqual(gates, ["review:google"]);
  assert.deepEqual(sent.map(({ provider, input }) => [provider, JSON.parse(input)]),
    ["google", "jev"].map(provider => [provider, { task, tool: "Bash", action: routine }]));
  assert.deepEqual(journal.decision(allowed.decisionId)?.tiers.map(turn => turn.profileId), [decisionProfile.primary]);
  const pending = status().decisionReview;
  assert.ok(pending?.mode === "live" && pending.monitor?.pending === 1);
  assert.deepEqual(measurements.usage("").byPurpose, { review: 1 });
  shadow.resolve(match(0, 1));
  await new Promise(resolve => setImmediate(resolve));
  const settled = status().decisionReview;
  assert.ok(settled?.mode === "live" && settled.monitor);
  assert.equal(settled.monitor.pending, 0);
  assert.equal(settled.monitor.allowDisagreements, 1);
  assert.equal(settled.monitor.recent[0].decisionId, allowed.decisionId);
  assert.doesNotMatch(JSON.stringify(settled), /charts|chart fixtures|session-1|file_path/);
  assert.deepEqual(measurements.usage("").byPurpose, { review: 2 });
  assert.equal(pipeline.applicable(allowed.decisionId, inspection.request), true);

  const rejected = await delivery.handle(target(3, unrelated.request.action, unrelated.request.requester.task));
  assert.ok(rejected.handled && rejected.result === "rejected" && rejected.code === "unrelated");
  assert.deepEqual(journal.decision(rejected.decisionId)?.tiers.map(turn => turn.family), ["gemini", "gpt"]);
  assert.deepEqual(answers, [0, 1]);

  pause = true;
  const held = pipeline.decide(target(4).request);
  await entering.promise;
  delegation.revoke("sample", { requestId: randomUUID() }, actor);
  gate.resolve(true);
  assert.deepEqual(await held, { kind: "held" });
  assert.equal(sent.length, 4);
  assert.equal(pipeline.applicable(allowed.decisionId, inspection.request), false);
});

test("stored or unreadable grants block both smoke and pilot starts in either mode", async () => {
  for (const config of [settings, liveSettings]) {
    for (const noSavedGrants of [undefined, () => false]) {
      const jobs = new PermissionReplayJobs({ core: () => fixture(async () => match(), { config }), noSavedGrants });
      for (const input of ["pilot" as const, { ...pilot, cases: [read] }]) {
        const result = await jobs.start(randomUUID(), input);
        assert.ok("error" in result && result.error === "blocked");
        assert.equal(jobs.current(), undefined);
      }
    }
  }
});

test("the CLI confirms a diagnostic pass only for the same inactive pilot with zero grants", async t => {
  const core = fixture(async (_provider, input) => inspectionScore(input));
  const result = await runReplay("pilot", { core });
  assert.deepEqual(result.issues, []);
  const status = {
    ...permissionAgentStatus(core, undefined, undefined), agent: "inactive", savedProjectGrants: 0,
    replay: { pilot: { cases: 240 }, latest: { id: result.id } },
  };
  const stderr: string[] = [];
  t.mock.method(console, "error", (line: string) => { stderr.push(line); });
  t.mock.method(console, "log", () => {});
  const follow = (changes: object) => handlePermissionsClientCommand(["replay"], { "--pilot": true, "--json": true }, {
    async json<T>(path: string): Promise<T> {
      if (path === "/permissions/status") return { ...status, ...changes } as T;
      assert.equal(path, "/permissions/replays");
      return { job: { state: "finished", result } } as T;
    },
  });
  await follow({});
  assert.ok(stderr.some(line => line.includes("Live delegation remains off")));
  assert.ok(stderr.every(line => !line.includes("can activate")));
  for (const changes of [{ savedProjectGrants: 1 }, { agent: "active" }, { readiness: { ready: true } },
    { replay: { pilot: { cases: 240 }, latest: { id: "older" } } }]) {
    await assert.rejects(follow(changes), /Could not confirm/);
  }
});

test("the owner status API reports an inactive pilot with a bad key and refuses diagnostic jobs", { timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "decisions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const googleKeyFile = join(root, "google"), jevKeyFile = join(root, "jev");
  writeFileSync(googleKeyFile, "sample-one", { mode: 0o600 });
  writeFileSync(jevKeyFile, "sample-two", { mode: 0o600 });
  chmodSync(jevKeyFile, 0o644);
  const permissionAgent = permissionAgentConfigSchema.parse({ ...profiles, decisionReview: { mode: "pilot", googleKeyFile, jevKeyFile } });
  const host = await startHost({ config: { permissionAgent } });
  try {
    const { status, body } = await host.fetchApi("/permissions/status", "owner");
    assert.equal(status, 200);
    assert.equal(body.savedProjectGrants, 0);
    assert.equal(body.agent, "inactive");
    assert.equal(body.readiness.ready, false);
    assert.deepEqual(body.decisionReview, decisionProfile);
    assert.equal(body.replay.pilot.cases, 240);
    assert.ok(body.readiness.reasons.includes("The decision reviewers are unavailable."));
    assert.doesNotMatch(JSON.stringify(body), /sample-one|sample-two|googleKeyFile|jevKeyFile/);
    const job = await host.fetchApi("/permissions/replays", "owner", {
      requestId: randomUUID(), set: { ...pilot, cases: [read] },
    });
    assert.equal(job.status, 409);
    assert.equal(job.body.code, "permission-pilot-blocked");
  } finally { await host.stop(); }
});

test("decision keys require distinct host files in a private directory outside enrolled workspaces", t => {
  const root = mkdtempSync(join(tmpdir(), "review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const googleKeyFile = join(root, "google"), jevKeyFile = join(root, "jev");
  const keys = { mode: "pilot" as const, googleKeyFile, jevKeyFile };
  const config = { permissionAgent: { decisionReview: keys }, projects: [] } as unknown as Config;
  writeFileSync(googleKeyFile, "first\n", { mode: 0o600 });
  writeFileSync(jevKeyFile, "second\n", { mode: 0o600 });
  validateDecisionDirectory(config);
  validateDecisionDirectory({ ...config, socketDir: join(root, "..", "new-runtime", "sockets") });
  assert.deepEqual(decisionKeys(keys), { google: "first", jev: "second" });
  const block = { ...profiles, decisionReview: keys };
  const parsed = permissionAgentConfigSchema.parse(block);
  assert.deepEqual(permissionAgentSettings({ permissionAgent: parsed }).strong, settings.strong);
  assert.equal(permissionAgentConfigSchema.parse({ ...block, decisionReview: { ...keys, mode: "live" } }).decisionReview?.mode, "live");
  for (const mode of ["auto", undefined]) {
    assert.equal(permissionAgentConfigSchema.safeParse({ ...block, decisionReview: { ...keys, mode } }).success, false);
  }
  assert.throws(() => validateDecisionDirectory({ ...config, stateDir: root }));
  assert.throws(() => validateDecisionDirectory({ ...config, projects: [{ path: join(root, "nested") }] } as Config));
  chmodSync(jevKeyFile, 0o644);
  assert.throws(() => decisionKeys(keys));
  unlinkSync(jevKeyFile);
  symlinkSync(googleKeyFile, jevKeyFile);
  assert.throws(() => decisionKeys(keys));
  unlinkSync(jevKeyFile);
  linkSync(googleKeyFile, jevKeyFile);
  assert.throws(() => decisionKeys(keys));
});
