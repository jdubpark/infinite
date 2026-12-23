import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionAgentSettings } from "../packages/host/src/permission-agent-config.js";
import { permissionAgentStatus } from "../packages/host/src/permission-agent-routes.js";
import { createPermissionAgentCore, permissionBinding } from "../packages/host/src/permission-core.js";
import { DecisionMonitor } from "../packages/host/src/permission-decision-monitor.js";
import { decisionReport, type DecisionComparison } from "../packages/host/src/permission-decision-review.js";
import { pilotDigest, wilson } from "../packages/host/src/permission-replay.js";
import { handlePermissionsClientCommand } from "../packages/host/src/permissions-cli.js";

const settings: PermissionAgentSettings = {
  decisionReview: { mode: "live", googleKeyFile: "/vault/google", jevKeyFile: "/vault/jev" },
  strong: [
    { id: "claude", provider: "claude", label: "Claude", model: "opus", effort: "high" },
    { id: "nano", provider: "nanocode", label: "GPT", model: "gpt-5.5", effort: "high", sha256: "a".repeat(64) },
  ],
  minCases: 100, maxMissRate: 0.05,
};
const primary = { elapsedMs: 10, scores: { relevant: 1, owner: 0, confidence: { relevant: 1, owner: 1 }, model: "private-model", inputTokens: 50, outputTokens: 2 } };
const shadow = { elapsedMs: 30, scores: { ...primary.scores, relevant: 0 } };
const comparison: DecisionComparison = { action: "allow", primary, shadow, differences: ["route", "relevance", "allow"] };

function host(monitor?: DecisionMonitor) {
  const score = { allowed: 30, rejected: 30, referred: 60, modelReferred: 10, strong: 40, unavailable: 0 };
  const result = {
    id: "passed", binding: permissionBinding(settings), setDigest: pilotDigest(), cases: 240, finishedAt: new Date().toISOString(),
    pilot: { claude: score, gpt: score }, issues: [], set: { missRate: wilson(0, 180) },
    decisionReview: decisionReport([{ ...comparison, caseId: "read" }]),
  };
  const core = createPermissionAgentCore({
    settings, results: { latest: () => ({ ...result, missRate: result.set.missRate }) },
    launcher: { supports: () => true, run: () => assert.fail("unexpected reviewer turn") },
    decisions: { gate: () => false, transport: { score: () => assert.fail("unexpected score"), close() {} } },
  });
  const status = () => ({ ...permissionAgentStatus(core, undefined, undefined, monitor), agent: "active", workspaces: [], savedProjectGrants: 0 });
  return { result, status };
}

test("permissions status shows pending live comparisons and reports only redacted discrepancies and failures", async t => {
  const monitor = new DecisionMonitor();
  const { status } = host(monitor);
  const stdout: string[] = [];
  t.mock.method(console, "log", (line: string) => stdout.push(line));
  const read = async (json: boolean) => {
    stdout.length = 0;
    await handlePermissionsClientCommand(["status"], { "--json": json }, { json: async <T>() => status() as T });
    return stdout.join("\n");
  };
  const slow = Promise.withResolvers<DecisionComparison>();
  monitor.observe("slow", slow.promise);
  const initial = JSON.parse(await read(true)).decisionReview;
  assert.equal(initial.mode, "live");
  assert.equal(initial.monitor.pending, 1);
  assert.equal(initial.monitor.shadowMeanMs, null);
  assert.deepEqual(initial.monitor.recent, []);

  monitor.observe("fallback", Promise.resolve({ action: "refer", primary: { elapsedMs: 20, failure: "timeout" }, shadow, differences: null }));
  monitor.observe("missing", Promise.resolve({ action: "allow", primary, shadow: { elapsedMs: 90, failure: "busy" }, differences: null }));
  monitor.observe("error", Promise.reject(new Error("private-diagnostic")));
  slow.resolve(comparison);
  await slow.promise;
  const raw = await read(true);
  assert.doesNotMatch(raw, /private-|scores|inputTokens|\/vault|KeyFile/);
  const report = JSON.parse(raw).decisionReview.monitor;
  assert.equal(report.startedAt, initial.monitor.startedAt);
  assert.equal(report.attempted, 4);
  assert.equal(report.pending, 0);
  assert.equal(report.allowed, 2);
  assert.equal(report.primaryUnavailable, 1);
  assert.equal(report.shadowUnavailable, 1);
  assert.equal(report.comparisonFailures, 1);
  assert.equal(report.disagreements, 1);
  assert.equal(report.routeDisagreements, 1);
  assert.equal(report.allowDisagreements, 1);
  assert.equal(report.primaryMeanMs, 13);
  assert.equal(report.shadowMeanMs, 50);
  assert.deepEqual(report.recent[0].differences, ["route", "relevance", "allow"]);
  assert.equal(report.recent[1].failure, "comparison");
  assert.equal(report.recent[2].shadowFailure, "busy");
  assert.equal(report.recent[3].primaryFailure, "timeout");
  const text = await read(false);
  assert.match(text, /live.*gemini-decision-2.*jev-latest/);
  assert.match(text, /4 attempted, 0 pending, 2 directly allowed/);
  assert.match(text, /slow.*allow.*route/);

  const batch = Array.from({ length: 21 }, () => Promise.resolve(comparison));
  batch.forEach((pending, i) => monitor.observe(`new-${i}`, pending));
  await Promise.all(batch);
  const latest = JSON.parse(await read(true)).decisionReview.monitor;
  assert.equal(latest.recent.length, 20);
  assert.equal(latest.recent[0].decisionId, "new-20");
  assert.equal(latest.disagreements, 22);
});

test("a live pilot prints one JSON report and confirms only current readiness for the same run and mode", async t => {
  const { status, result } = host();
  const stdout: string[] = [], stderr: string[] = [];
  t.mock.method(console, "log", (line: string) => stdout.push(line));
  t.mock.method(console, "error", (line: string) => stderr.push(line));
  const replay = (changes: object) => {
    let finished = false;
    return handlePermissionsClientCommand(["replay"], { "--pilot": true, "--json": true }, {
      async json<T>(path: string): Promise<T> {
        if (path === "/permissions/status") return { ...status(), ...(finished && changes) } as T;
        assert.equal(path, "/permissions/replays");
        finished = true;
        return { job: { state: "finished", result } } as T;
      },
    });
  };
  await replay({});
  assert.deepEqual(JSON.parse(stdout.join("\n")), result);
  assert.match(stderr.join("\n"), /ready for live Decision 2 review/);
  assert.doesNotMatch(stderr.join("\n"), /delegation (remains|stays) off/);
  for (const changes of [{ decisionReview: { mode: "pilot" } }, { readiness: { ready: false } }, { replay: { latest: { id: "older" } } }])
    await assert.rejects(replay(changes), /Could not confirm readiness/);
});
