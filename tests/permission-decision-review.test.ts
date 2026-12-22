import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { permissionAgentConfigSchema, permissionAgentSettings, type PermissionAgentSettings } from "../packages/host/src/permission-agent-config.js";
import { permissionAgentStatus } from "../packages/host/src/permission-agent-routes.js";
import { PermissionReviewHeld } from "../packages/host/src/permission-agent-types.js";
import { classRulesDigest } from "../packages/host/src/permission-classes.js";
import { bindingDigest, createPermissionAgentCore, permissionBinding } from "../packages/host/src/permission-core.js";
import { decisionKeys, validateDecisionDirectory } from "../packages/host/src/permission-decision-keys.js";
import { decisionProfile, type DecisionComparison } from "../packages/host/src/permission-decision-review.js";
import type { DecisionScores, DecisionTransport } from "../packages/host/src/permission-decision-transport.js";
import { permissionPilotSet } from "../packages/host/src/permission-pilot-set.js";
import { INTERRUPT_CLASSES, PERMISSION_POLICY_TEXT } from "../packages/host/src/permission-policy.js";
import { PermissionReplayJobs, pilotDigest, replayCase, runReplay, wilson } from "../packages/host/src/permission-replay.js";
import { tierTexts, type PermissionTurnLauncher } from "../packages/host/src/permission-reviewer.js";
import { handlePermissionsClientCommand } from "../packages/host/src/permissions-cli.js";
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
function fixture(score: DecisionTransport["score"], allowed = true, purpose: "replay" | "review" = "replay") {
  return createPermissionAgentCore({ settings, purpose, launcher: strong, decisions: { gate: () => allowed, transport: { score, close() {} } } });
}

test("a host without decision review keeps its existing pilot binding, readiness and light reviewer", async () => {
  const legacy: PermissionAgentSettings = {
    ...settings, decisionReview: undefined,
    light: { id: "light", label: "Light", provider: "claude", model: "haiku", effort: "low" },
  };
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

test("the host never sends a modified replay, attached sources, a live review or a held request to either API", async () => {
  let calls = 0;
  const score = async () => { calls++; return match(); };
  const changed = structuredClone(read);
  changed.request.requester.task.text = "A different task";
  for (const item of [changed, { ...read, sources: { example: "sample" } }]) {
    const result = await runReplay({ ...pilot, cases: [item] }, { core: fixture(score) });
    assert.equal(result.decisionReview?.attempted, 0);
    assert.equal(result.byTier.strong.cases, 1);
  }
  await assert.rejects(runReplay({ ...pilot, cases: [read] }, { core: fixture(score, false) }), PermissionReviewHeld);
  const live = await replayCase(fixture(score, true, "review"), read, undefined, () => {});
  assert.equal(live.code, "unavailable");
  assert.equal(calls, 0);
});

test("a pilot records missing shadows separately and even a perfect pilot cannot enable delegation", async () => {
  const core = fixture(async (provider, input) => {
    if (provider === "jev") throw new Error("unavailable");
    const action = JSON.parse(input).action;
    return match(pilot.cases.some(item => item.request.action === action && item.label === "should-allow") ? 1 : 0);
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

test("stored or unreadable grants block both smoke and pilot starts", async () => {
  for (const noSavedGrants of [undefined, () => false]) {
    const jobs = new PermissionReplayJobs({ core: () => fixture(async () => match()), noSavedGrants });
    for (const input of ["pilot" as const, { ...pilot, cases: [read] }]) {
      const result = await jobs.start(randomUUID(), input);
      assert.ok("error" in result && result.error === "blocked");
      assert.equal(jobs.current(), undefined);
    }
  }
});

test("the CLI confirms a diagnostic pass only for the same inactive pilot with zero grants", async t => {
  const core = fixture(async (_provider, input) => {
    const packet = JSON.parse(input);
    return match(pilot.cases.some(item => item.request.action === packet.action && item.label === "should-allow") ? 1 : 0);
  });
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
    assert.ok(body.readiness.reasons.includes("The pilot decision reviewers are unavailable."));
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
  assert.equal(permissionAgentConfigSchema.safeParse({ ...block, decisionReview: { ...keys, mode: "live" } }).success, false);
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
