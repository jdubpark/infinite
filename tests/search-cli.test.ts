import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { hostEntryArgs, startHost } from "./helpers.js";
import { limitLineup, mixedLineup } from "./team-fixture.js";

const exec = promisify(execFile);

test("owner CLI saves search and relay modes, preserves owner settings, and reports the effective search state", { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "infinite-search-cli-"));
  const repoPath = join(root, "sample");
  const unrelatedPath = join(root, "other");
  const checks = [{ command: "git", args: ["status", "--short"] }];
  mkdirSync(repoPath);
  mkdirSync(unrelatedPath);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoPath, stdio: "ignore" });
  git("init", "--initial-branch=main");
  writeFileSync(join(repoPath, "tracked.txt"), "committed\n");
  git("add", "tracked.txt");
  git("-c", "user.name=Example", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Initial fixture");
  const fresh = join(root, "fresh");
  cpSync(repoPath, fresh, { recursive: true });
  const host = await startHost({ config: {
    projects: [
      { id: "sample", name: "Sample", path: repoPath, team: { checks, routing: { mode: "shadow" } } },
      { id: "fresh", name: "Fresh", path: fresh },
      { id: "other", name: "Other", path: unrelatedPath, team: { checks, search: { mode: "off" } } },
    ],
    teams: { workspaceDir: join(root, "team-workspaces"), lineup: {
      ...limitLineup, coordinator: { ...mixedLineup.coordinator, tier: "strong" },
    } },
  } });
  const clientFile = join(host.root, "client.json");
  writeFileSync(clientFile, JSON.stringify({ origin: host.origin, token: host.tokens.owner }), { mode: 0o600 });
  const invoke = (...args: string[]) => exec(process.execPath, [...hostEntryArgs("client-entry"), "--client-config", clientFile, ...args]);
  const enroll = (...args: string[]) => invoke("repo", "init", repoPath, "--project", "sample", ...args, "--json");
  const getTeam = async (projectId: string) => {
    const response = await host.fetchApi(`/projects/${projectId}/team`, "owner");
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  try {
    const other = await getTeam("other");
    await invoke("repo", "init", fresh, "--project", "fresh", "--check-json", JSON.stringify(checks), "--search", "measure", "--json");
    assert.equal((await getTeam("fresh")).team.permissions?.mode, "coordinator");
    const first = JSON.parse((await enroll("--check-json", JSON.stringify(checks), "--permissions", "off", "--search", "measure", "--search-start", "together", "--search-share", "0.15", "--optimization-relay", "shadow")).stdout);
    assert.deepEqual(first.team.search, { mode: "measure", start: "together", share: 0.15 });
    assert.equal(first.team.optimizationRelay.mode, "shadow");

    const profile = {
      command: "a".repeat(64), name: "duration", unit: "ms", evaluator: "check.mjs", inputs: ["input.json"],
      pinDigest: "b".repeat(64), environmentDigest: "c".repeat(64),
      calibration: { baseline: "d".repeat(40), teamIds: [randomUUID(), randomUUID()], frozenAt: "2026-01-01T00:00:00.000Z", tolerance: 1, deterministic: false },
    };
    const ownerSettings = { handoff: "off", objective: { prompts: "on", register: "on", intentCheck: "on" } };
    const saved = await host.fetchApi("/projects/sample/team", "owner", {
      requestId: randomUUID(), revision: first.revision,
      team: { ...first.team, ...ownerSettings, search: { ...first.team.search, attempts: 4, gateMinutes: 11 }, optimizationRelay: { mode: "shadow", profile } },
    }, undefined, "PUT");
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const activated = await enroll("--search", "live", "--optimization-relay", "auto");
    assert.match(activated.stderr, /routing.*shadow/i);
    assert.ok(!activated.stdout.includes(profile.environmentDigest), "the enrollment summary omits private profile details");
    const configured = await getTeam("sample");
    assert.deepEqual(configured.team.search, { mode: "live", start: "together", share: 0.15, attempts: 4, gateMinutes: 11 });
    assert.deepEqual(configured.team.optimizationRelay, { mode: "auto", profile });
    assert.equal(configured.team.handoff, ownerSettings.handoff);
    assert.deepEqual(configured.team.objective, ownerSettings.objective);
    assert.deepEqual(configured.team.checks, checks);
    assert.equal(configured.team.permissions, undefined);
    assert.deepEqual(configured.team.routing, { mode: "shadow" });
    assert.deepEqual(await getTeam("other"), other);

    const status = JSON.parse((await invoke("search", "status", "sample", "--json")).stdout);
    const actual = await host.fetchApi("/search/projects/sample", "owner");
    assert.equal(actual.status, 200);
    assert.deepEqual(status, actual.body);
    assert.equal(status.policy.mode, "live");
    assert.equal(status.backend, "local");
    assert.equal(status.routing, "shadow");
    assert.equal(status.requiredMinutes, 215);
    assert.equal(status.ready, false);
    assert.equal(status.paused, false);
    assert.ok(status.blockedBy.length > 0);
    assert.deepEqual(status.relay, { mode: "auto", profile: true });
    assert.equal(status.appliedStartsNeeded, 6);
    assert.equal(status.relayReadiness.staticEligible, false);
    assert.equal(status.relayReadiness.goalEvidence, "required");
    assert.ok(status.relayReadiness.blockedBy.includes("approval-unavailable"));
    assert.ok(status.relayReadiness.blockedBy.includes("metric-check-unavailable"));
    assert.ok(status.relayReadiness.blockedBy.includes("reviewer-isolation"));
    assert.ok(status.relayReadiness.blockedBy.includes("intent-check-isolation"));
    assert.deepEqual(status.relayReadiness.roleBlockers, {
      reviewer: ["provider-unsupported", "sprite-unavailable"], "intent-checker": ["provider-unsupported", "sprite-unavailable"],
    });
    for (const role of ["controller", "viewer"] as const) {
      const paired = await host.fetchApi("/search/projects/sample", role);
      assert.equal(paired.status, 200);
      assert.deepEqual(paired.body.relayReadiness, status.relayReadiness);
    }
    assert.ok(!JSON.stringify(status.relayReadiness).includes(limitLineup.reviewer.label));
    assert.ok(!JSON.stringify(status.relayReadiness).includes(limitLineup.reviewer.id));
    assert.ok(!JSON.stringify(status).includes(profile.environmentDigest));
    assert.ok(!JSON.stringify(status).includes(profile.calibration.teamIds[0]));
    const summary = (await invoke("search", "status", "sample")).stdout;
    assert.match(summary, /live/i);
    assert.match(summary, /routing.*shadow/i);
    assert.match(summary, /blocked|not ready/i);
    assert.match(summary, /relay.*auto/i);
    assert.match(summary, /215 minutes remaining/);
    assert.match(summary, /disposable host checkouts/);
    assert.match(summary, /0 shadow decisions \(target 50, 50 remaining\)/);
    assert.match(summary, /Applied starts \(last 100\) 0/);
    assert.match(summary, /needs 6 more ordinary applied starts/);
    assert.match(summary, /host will keep the ordinary handoff/);
    assert.match(summary, /owner has not approved the held-out results/);
    assert.match(summary, /metric must match exactly one configured check/);
    assert.match(summary, /approved reviewer needs an isolated Sprite\.\n    A required provider is unsupported in Sprites\./);
    assert.match(summary, /plan needs an independent intent checker in a Sprite\.\n    A required provider is unsupported in Sprites\./);

    await invoke("search", "pause", "sample");
    assert.equal(JSON.parse((await invoke("search", "status", "sample", "--json")).stdout).paused, true);
    await invoke("search", "resume", "sample");
    const resumed = JSON.parse((await invoke("search", "status", "sample", "--json")).stdout);
    assert.equal(resumed.paused, false);
    assert.equal(resumed.ready, false, "resuming does not remove the routing prerequisite");
    assert.equal(resumed.policy.mode, "live");

    for (const invalid of [["--search", "auto"], ["--search-start", "now"], ["--search-share", "0.26"], ["--search-share", "-0.1"], ["--search-share", ""], ["--optimization-relay", "live"]]) {
      await assert.rejects(enroll(...invalid), (error: { stderr: string }) => error.stderr.includes(invalid[0]));
    }
    await assert.rejects(invoke("search", "pause", "sample/other"));
    await assert.rejects(invoke("search", "resume", "sample", "other"));
    await assert.rejects(invoke("search", "status", "sample", "--search", "live"));
    assert.deepEqual(await getTeam("sample"), configured);
  } finally {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
