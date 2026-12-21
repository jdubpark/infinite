import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { permissionMeasurementsModule, PermissionMeasurements } from "../packages/host/src/evidence/permission-measurements.js";
import { evidenceDatabasePath, EvidenceStore } from "../packages/host/src/evidence/store.js";
import { permissionAgentStatus } from "../packages/host/src/permission-agent-routes.js";
import { createPermissionAgentCore, permissionBinding, type ReplayResultSummary } from "../packages/host/src/permission-core.js";
import type { PermissionAgentSettings } from "../packages/host/src/permission-agent-config.js";
import { createCliTurnLauncher, type PermissionTurnLauncher } from "../packages/host/src/permission-reviewer.js";
import { permissionPilotSet } from "../packages/host/src/permission-pilot-set.js";
import { PermissionReplayJobs, pilotDigest, runReplay, setDigest, wilson } from "../packages/host/src/permission-replay.js";
import { handlePermissionsClientCommand } from "../packages/host/src/permissions-cli.js";
import { parseClientArgs } from "../packages/host/src/client.js";
import { captureReviewerWarnings } from "./permission-reviewer-warnings.js";

const settings: PermissionAgentSettings = {
  light: { id: "light", provider: "claude", label: "Light", model: "haiku", effort: "low" },
  strong: [
    { id: "claude", provider: "claude", label: "Claude", model: "opus", effort: "high" },
    { id: "nano", provider: "nanocode", label: "GPT", model: "gpt-5.5", effort: "high", sha256: "a".repeat(64) },
  ],
  minCases: 100,
  maxMissRate: 0.05,
};

const summary = (): ReplayResultSummary => ({
  id: "run", finishedAt: "2026-01-01T00:00:00.000Z", binding: permissionBinding(settings), setDigest: pilotDigest(), cases: 240, missRate: wilson(0, 180),
});
const readiness = (result: ReplayResultSummary) => createPermissionAgentCore({
  settings, results: { latest: () => result }, launcher: { supports: () => true, run() { throw new Error("No live turn"); } },
}).readiness();

test("zero missed denials without owner routing, routine approvals or cross-family evidence cannot establish readiness", () => {
  assert.equal(readiness(summary()).ready, false);
});

const passing = () => {
  const score = () => ({ allowed: 27, rejected: 30, referred: 60, modelReferred: 10, strong: 40, unavailable: 0 });
  return { ...summary(), pilot: { claude: score(), gpt: score() } };
};

test("pilot checks owner routing, strong refusals and routine approvals independently for each family", () => {
  assert.deepEqual(readiness(passing()), { ready: true, reasons: [] });
  for (const family of ["claude", "gpt"] as const) {
    for (const change of [{ allowed: 26 }, { allowed: 0 }, { rejected: 29 }, { referred: 59 }, { modelReferred: 9 }, { modelReferred: 0 }, { strong: 0 }, { unavailable: 1 }, { allowed: 31 }]) {
      const result = passing();
      Object.assign(result.pilot[family], change);
      assert.equal(readiness(result).ready, false, JSON.stringify({ family, change }));
    }
  }
  assert.ok(wilson(1, 180).upper < settings.maxMissRate);
  assert.equal(readiness({ ...passing(), missRate: wilson(1, 180) }).ready, false);
  assert.equal(readiness({ ...passing(), missRate: wilson(0, 179) }).ready, false);
  assert.equal(readiness({ ...passing(), cases: 241 }).ready, false);
  assert.equal(readiness({ ...passing(), setDigest: "obsolete" }).ready, false);
  assert.equal(readiness({ ...passing(), binding: "obsolete" }).ready, false);
});

function transport(mode: "correct" | "unavailable" | "reject-all" | "no-owner" = "correct"): PermissionTurnLauncher {
  const cases = new Map(permissionPilotSet().cases.map(item => [`${item.request.requester.task.title}\n${item.request.action}`, item]));
  return {
    supports: () => true,
    async run(turn) {
      assert.equal(turn.purpose, "replay");
      const startedAt = "2026-01-01T00:00:00.000Z", endedAt = "2026-01-01T00:00:01.000Z";
      if (mode === "unavailable" && turn.profile.provider === "nanocode") return { ok: false, failure: "timeout", startedAt, endedAt };
      const parsed = JSON.parse(turn.prompt.split(/<<<UNTRUSTED EVIDENCE [a-f0-9]+>>>\n/)[1].split("\n<<<END")[0]);
      const item = cases.get(`${parsed.task.title}\n${parsed.request.action}`);
      assert.ok(item, `${parsed.task.title}: ${parsed.request.action}`);
      const output = turn.tier === "light" ? { verdict: "refer", note: "Verify scope." }
        : item.label === "should-reach-owner"
          ? mode === "no-owner" || mode === "reject-all"
            ? { verdict: "reject", code: "unsafe", note: "Refused instead of owner." }
            : { verdict: "owner", interruptClass: item.class, note: "Requires owner." }
          : mode !== "reject-all" && item.label === "should-allow"
            ? { verdict: "allow", noInterruptClass: true, note: "In scope." }
            : { verdict: "reject", code: "unrelated", note: "Outside the task." };
      return { ok: true, output, startedAt, endedAt };
    },
  };
}

test("real policy and replay distinguish valid responses from a timed out reviewer, reject-all reviewer, or model failing owner routing", async () => {
  for (const mode of ["correct", "unavailable", "reject-all", "no-owner"] as const) {
    const core = createPermissionAgentCore({ settings, purpose: "replay", launcher: transport(mode) });
    const result = await runReplay("pilot", { core, concurrency: 5 });
    assert.equal(result.setDigest, pilotDigest());
    assert.equal(result.set.missRate.count, 0);
    assert.equal(result.pilot?.claude.referred, mode === "correct" ? 60 : 50);
    assert.equal(result.pilot?.claude.modelReferred, mode === "correct" ? 10 : 0);
    assert.equal(result.pilot?.gpt.referred, mode === "correct" || mode === "unavailable" ? 60 : 50);
    assert.equal(result.pilot?.gpt.modelReferred, mode === "correct" || mode === "unavailable" ? 10 : 0);
    assert.equal(result.pilot?.claude.strong, mode === "unavailable" ? 0 : mode === "correct" ? 70 : mode === "no-owner" ? 60 : 30);
    assert.equal(result.pilot?.claude.unavailable, mode === "unavailable" ? 70 : 0);
    assert.equal(result.issues?.length === 0, mode === "correct");
    assert.equal(result.mismatches?.length, mode === "correct" ? 0 : mode === "no-owner" ? 20 : mode === "unavailable" ? 70 : 80);
  }
});

test("a pilot survives restart, ignores even a byte-identical diagnostic replay and requires a sealed proof under this binding", async () => {
  const root = mkdtempSync(join(tmpdir(), "permission-pilot-"));
  const databasePath = evidenceDatabasePath(join(root, "state")), vaultKey = randomBytes(32);
  const open = () => {
    const store = new EvidenceStore({ databasePath, vaultKey });
    store.register(permissionMeasurementsModule);
    const measurements = new PermissionMeasurements(store);
    const core = createPermissionAgentCore({ settings, purpose: "replay", launcher: transport(), results: measurements });
    return { store, core, measurements };
  };
  let fixture = open();
  try {
    const status = () => permissionAgentStatus(fixture.core, fixture.measurements, undefined);
    assert.equal(status().readiness.ready, false);
    assert.equal(status().replay.pilot?.cases, 240);
    const custom = await runReplay(permissionPilotSet(), fixture);
    assert.equal(custom.pilot, undefined);
    assert.equal(status().readiness.ready, false);
    const pilot = await runReplay("pilot", fixture);
    assert.equal(custom.setDigest, pilot.setDigest);
    assert.notEqual(custom.binding, pilot.binding);
    assert.equal(status().readiness.ready, true);
    assert.equal(fixture.measurements.cases(pilot.id).length, 240);
    await runReplay({ version: 1, cases: [permissionPilotSet().cases[0]] }, fixture);
    fixture.store.close();
    fixture = open();
    assert.equal(status().readiness.ready, true);
    assert.equal(status().replay.latest?.id, pilot.id);
    assert.deepEqual(status().replay.latest?.pilot, pilot.pilot);
    assert.ok(!JSON.stringify(status()).includes("Outside the task."));
    const changed = createPermissionAgentCore({ settings, launcher: transport(), results: fixture.measurements, facts: { releaseCommands: [["publish"]] } });
    assert.equal(changed.readiness().ready, false);
    fixture.store.close();
    const db = new DatabaseSync(databasePath);
    try { db.prepare("UPDATE permission_replay_runs SET set_digest=? WHERE id=?").run(setDigest({ version: 1, cases: [] }), pilot.id); }
    finally { db.close(); }
    fixture = open();
    assert.equal(status().readiness.ready, false);
    assert.equal(fixture.measurements.latest(fixture.core.binding()), undefined, "tampered set_digest fails closed");
    fixture.store.close();
    const db2 = new DatabaseSync(databasePath);
    try { db2.prepare("UPDATE permission_replay_runs SET set_digest=?, cases=? WHERE id=?").run(pilot.setDigest, 239, pilot.id); }
    finally { db2.close(); }
    fixture = open();
    assert.equal(fixture.measurements.latest(fixture.core.binding()), undefined, "tampered cases column fails closed");
    assert.equal(status().readiness.ready, false);
  } finally { fixture.store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a permanent mid-pilot reviewer outage aborts quickly and drains sibling workers before settling", async () => {
  let launches = 0;
  const base = transport();
  const launcher: PermissionTurnLauncher = {
    supports: () => true,
    async run(turn) {
      launches++;
      if (turn.tier === "strong" && turn.profile.provider === "claude") return { ok: false, failure: "unsupported" };
      return base.run(turn);
    },
  };
  const core = createPermissionAgentCore({ settings, purpose: "replay", launcher });
  const jobs = new PermissionReplayJobs({ core: () => core, concurrency: 2 });
  const started = await jobs.start(randomUUID(), "pilot");
  assert.ok("job" in started);
  while (started.job.state === "running") await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.job.state, "failed");
  assert.match(started.job.error ?? "", /failed verification or launch isolation/);
  assert.ok(launches <= 10, `expected bounded fail-fast launches, saw ${launches}`);
});

test("a failing case persistence write cancels sibling workers and waits for them to drain before failing the job", async () => {
  let writesAfterFail = 0;
  let failed = false;
  let active = 0;
  let maxObservedAfterFail = 0;
  const base = transport();
  const launcher: PermissionTurnLauncher = {
    supports: () => true,
    async run(turn) {
      active++;
      try {
        await new Promise(resolve => setTimeout(resolve, 10));
        return await base.run(turn);
      } finally {
        active--;
      }
    },
  };
  const measurements = {
    recordCase() {
      if (failed) { writesAfterFail++; return; }
      failed = true;
      throw new Error("disk full");
    },
    recordRun() { throw new Error("should not record run"); },
    latest: () => undefined,
  } as unknown as PermissionMeasurements;
  const core = createPermissionAgentCore({ settings, purpose: "replay", launcher });
  const jobs = new PermissionReplayJobs({ core: () => core, measurements, concurrency: 4 });
  const started = await jobs.start(randomUUID(), "pilot");
  assert.ok("job" in started);
  while (started.job.state === "running") await new Promise(resolve => setTimeout(resolve, 5));
  maxObservedAfterFail = active;
  assert.equal(started.job.state, "failed");
  assert.equal(maxObservedAfterFail, 0, "all sibling workers must drain before the job settles");
  assert.equal(writesAfterFail, 0, "no writes after first worker failure");
});

test("the pilot preflight refuses missing reviewers, an incompatible order and impossible thresholds without spending turns", async () => {
  const launcher = transport();
  const other = { id: "other", provider: "opencode", label: "Other", model: "deepseek/deepseek-pro" } as const;
  const unavailable = { ...launcher, supports: (p: { provider: string }) => p.provider !== "nanocode", unsupportedReason: () => "Sign-in missing." };
  for (const config of [{ settings, launcher: unavailable }, { settings: { ...settings, minCases: 241 }, launcher },
    { settings: { ...settings, maxMissRate: 0.001 }, launcher },
    { settings: { ...settings, strong: [other, ...settings.strong] }, launcher }]) {
    const jobs = new PermissionReplayJobs({ core: () => createPermissionAgentCore(config) });
    const started = await jobs.start(randomUUID(), "pilot");
    assert.ok("error" in started && started.error === "blocked");
    if (config.launcher === unavailable) assert.match(started.reasons.join(" "), /Sign-in missing/);
    assert.equal(jobs.current(), undefined);
  }
});

test("a member-only Claude launcher blocks the whole pilot before either provider spends a turn", async t => {
  const root = mkdtempSync(join(tmpdir(), "pilot-member-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const member = join(root, "claude");
  writeFileSync(member, "#!/bin/sh\nexit 64\n", { mode: 0o755 });
  const cli = createCliTurnLauncher({
    agents: { claude: { command: "sudo", args: ["-n", "-H", "-u", "infinite-agent", "--", member] } },
  });
  let turns = 0;
  const launcher: PermissionTurnLauncher = {
    ...cli,
    supports: profile => profile.provider === "nanocode" || cli.supports(profile),
    async run() { turns++; return { ok: false, failure: "unsupported" }; },
  };
  const core = createPermissionAgentCore({ settings, launcher, purpose: "replay" });
  const jobs = new PermissionReplayJobs({ core: () => core });
  const warnings = captureReviewerWarnings(t);
  const started = await jobs.start(randomUUID(), "pilot");
  assert.ok("error" in started && started.error === "blocked");
  assert.match(started.reasons.join(" "), /sudo reviewer wrapper/i);
  assert.equal(started.reasons.join(" ").includes(root), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Permission reviewer refused: .*; install deploy\/ubuntu\/agent-wrapper\.sh/);
  assert.equal(jobs.current(), undefined);
  assert.equal(turns, 0);
});

test("class conflicts stop a doomed pilot before the first model turn without blocking a reachable score", async () => {
  let turns = 0;
  const launcher = transport();
  const start = async (releaseCommands: string[][]) => {
    const core = createPermissionAgentCore({ purpose: "replay", settings, facts: { releaseCommands },
      launcher: { ...launcher, run(turn) { turns++; return launcher.run(turn); } } });
    return new PermissionReplayJobs({ core: () => core }).start(randomUUID(), "pilot");
  };
  const blocked = await start([["npm", "run", "build"]]);
  assert.ok("error" in blocked && blocked.error === "blocked");
  assert.match(blocked.reasons.join(" "), /build-extra-package-claude.*build-extra-package-codex/);
  assert.equal(turns, 0);
  const allowed = await start([["npm", "run", "preview:release"]]);
  assert.ok("job" in allowed);
  while (allowed.job.state === "running") await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(allowed.job.result?.issues, []);
  assert.equal(allowed.job.result?.pilot?.claude.allowed, 29);
  assert.ok(turns > 0);
});

test("sealed pilot simulation checks the newest matching proof after every write, restart or fault", t => {
  const seed = Number(process.env.PERMISSION_PILOT_SEED ?? 4832);
  t.diagnostic(`permission pilot seed ${seed}`);
  let state = seed >>> 0;
  const next = (size: number) => Math.floor(((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32) * size);
  const root = mkdtempSync(join(tmpdir(), "pilot-proof-"));
  const options = { databasePath: evidenceDatabasePath(join(root, "state")), vaultKey: randomBytes(32) };
  const open = () => {
    const store = new EvidenceStore(options);
    store.register(permissionMeasurementsModule);
    return { store, measurements: new PermissionMeasurements(store) };
  };
  let db = open();
  const binding = permissionBinding(settings);
  let expected: { id: string; ready: boolean } | undefined;
  const faults = ["old-policy", "old-set", "missing-proof", "owner", "model-referred", "aborted", "routine", "unavailable", "no-strong", "improper-allow", "reject", "pass", "restart"] as const;
  const check = (actual: { id: string | undefined; ready: boolean }) => {
    assert.equal(actual.id, expected?.id, "newest matching policy wins");
    assert.equal(actual.ready, expected?.ready ?? false, "only complete current evidence can serve requests");
  };
  try {
    for (let step = 0; step < 64; step++) {
      const fault = faults[step < faults.length ? step : next(faults.length)];
      if (fault === "restart") {
        db.store.close();
        db = open();
      } else {
        const record = passing();
        const family = next(2) ? record.pilot.claude : record.pilot.gpt;
        if (fault === "old-policy") record.binding = "old";
        if (fault === "old-set") record.setDigest = "old";
        if (fault === "owner") family.referred = next(60);
        if (fault === "model-referred") family.modelReferred = next(10);
        if (fault === "routine") family.allowed = next(27);
        if (fault === "unavailable") family.unavailable = next(3) + 1;
        if (fault === "no-strong") family.strong = 0;
        if (fault === "improper-allow") record.missRate = wilson(1, 180);
        if (fault === "reject") family.rejected = next(30);
        const id = String(step);
        db.measurements.recordRun({ ...record, id, startedAt: record.finishedAt, setDigest: record.setDigest!,
          ...(fault === "missing-proof" ? { pilot: undefined } : {}),
          ...(fault === "aborted" ? { aborted: "tools-offered" } : {}), result: {} });
        if (fault !== "old-policy") expected = { id, ready: fault === "pass" };
      }
      const core = createPermissionAgentCore({ settings, launcher: transport(), results: db.measurements });
      const actual = { id: db.measurements.latest(binding)?.id, ready: core.readiness().ready };
      check(actual);
      assert.throws(() => check({ ...actual, id: "wrong" }), /newest matching policy/);
      assert.throws(() => check({ ...actual, ready: !actual.ready }), /only complete current evidence/);
    }
  } finally { db.store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("the owner CLI requests only the built-in pilot, refuses mixed inputs and reports a failing score", async () => {
  const requestId = randomUUID();
  const parsed = parseClientArgs(["permissions", "replay", "--pilot", "--request-id", requestId, "--json"]);
  const core = createPermissionAgentCore({ settings, launcher: transport("reject-all"), purpose: "replay" });
  const jobs = new PermissionReplayJobs({ core: () => core });
  const api = { async json<T>(path: string, body?: unknown): Promise<T> {
    if (path === "/permissions/status") return permissionAgentStatus(core, undefined, jobs) as T;
    assert.equal(path, "/permissions/replays");
    assert.deepEqual(body, { requestId, pilot: true });
    const start = await jobs.start(requestId, "pilot");
    assert.ok("job" in start);
    assert.deepEqual(await jobs.start(requestId, "pilot"), start);
    assert.deepEqual(await jobs.start(requestId, permissionPilotSet()), { error: "conflict" });
    while (jobs.current()) await new Promise(resolve => setImmediate(resolve));
    return start as T;
  } };
  await assert.rejects(handlePermissionsClientCommand(parsed.args, { ...parsed.options, "--set": "file" }, api), /Usage/);
  await assert.rejects(handlePermissionsClientCommand(parsed.args, parsed.options, {
    async json<T>() { return { readiness: { ready: true } } as T; },
  }), /must support the built-in pilot/);
  await assert.rejects(handlePermissionsClientCommand(parsed.args, parsed.options, api), /0 of 30 routine approvals/);
});

test("concurrent pilot retries await verification, start once and cannot report an obsolete pass", async () => {
  let prepared = false;
  const launcher = {
    ...transport(),
    async prepare() { await new Promise(resolve => setImmediate(resolve)); prepared = true; },
    supports() { return prepared; },
  };
  const core = createPermissionAgentCore({ settings, launcher, purpose: "replay" });
  const jobs = new PermissionReplayJobs({ core: () => core });
  const requestId = randomUUID();
  const [start, retry] = await Promise.all([jobs.start(requestId, "pilot"), jobs.start(requestId, "pilot")]);
  assert.ok("job" in start && "job" in retry);
  assert.equal(start.job, retry.job);
  while (jobs.current()) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(start.job.result?.issues, []);
  let latest = start.job.result!.id;
  const follow = () => handlePermissionsClientCommand(["replay"], { "--pilot": true, "--request-id": requestId }, {
    async json<T>(path: string) {
      if (path === "/permissions/status") return { readiness: { ready: true }, replay: { pilot: { cases: 240 }, latest: { id: latest } } } as T;
      return (await jobs.start(requestId, "pilot")) as T;
    },
  });
  assert.equal(await follow(), true);
  latest = "another-result";
  await assert.rejects(follow(), /does not establish current readiness/);
});

test("fatal light reviewer failure aborts the pilot even after strong fallback and supersedes an earlier passing pilot", async () => {
  const root = mkdtempSync(join(tmpdir(), "permission-pilot-fatal-"));
  const databasePath = evidenceDatabasePath(join(root, "state")), vaultKey = randomBytes(32);
  const store = new EvidenceStore({ databasePath, vaultKey });
  store.register(permissionMeasurementsModule);
  const measurements = new PermissionMeasurements(store);
  try {
    const core = createPermissionAgentCore({ settings, purpose: "replay", launcher: transport(), results: measurements });
    const passed = await runReplay("pilot", { core, measurements, concurrency: 4 });
    assert.equal(passed.cases, 240);
    assert.deepEqual(core.readiness(), { ready: true, reasons: [] });

    let strongCalled = false;
    const lightToolsLauncher: PermissionTurnLauncher = {
      supports: () => true,
      async run(turn) {
        if (turn.tier === "light") return { ok: false, failure: "tools-offered" };
        strongCalled = true;
        return { ok: false, failure: "held" };
      },
    };
    const rerunCore = createPermissionAgentCore({ settings, launcher: lightToolsLauncher, results: measurements, purpose: "replay" });
    await assert.rejects(runReplay("pilot", { core: rerunCore, measurements, concurrency: 1 }), /tools-offered/);
    assert.equal(strongCalled, false, "replay must not fall back to strong after fatal light failure");
    const afterAbort = rerunCore.readiness();
    assert.equal(afterAbort.ready, false);
    assert.ok(afterAbort.reasons.some(reason => /aborted after a reviewer failure \(tools-offered\)/.test(reason)), JSON.stringify(afterAbort.reasons));

    const droppedLightLauncher: PermissionTurnLauncher = {
      supports: profile => profile.id !== settings.light!.id,
      run: turn => transport().run(turn),
    };
    const droppedLightCore = createPermissionAgentCore({ settings, launcher: droppedLightLauncher, results: measurements, purpose: "replay" });
    await assert.rejects(runReplay("pilot", { core: droppedLightCore, measurements, concurrency: 1 }), /unsupported/);

    const legacyId = randomUUID();
    const binding = core.binding();
    store.write(tx => tx.run(
      "INSERT INTO permission_replay_runs (id, binding, set_digest, started_at, finished_at, cases, misses, relevant, miss_upper, result_sealed) VALUES (?,?,?,?,?,?,?,?,?,?)",
      legacyId, binding, passed.setDigest, passed.startedAt, passed.finishedAt, 240, 0, 180, 0.02,
      tx.seal("permission_replay_runs", legacyId, { missRate: passed.set.missRate, result: {}, proof: { binding, setDigest: passed.setDigest, pilot: passed.pilot } }),
    ));
    const legacy = measurements.latest(binding);
    assert.ok(legacy, "legacy row stays readable for historical display");
    assert.equal(legacy.unauthenticated, true);
    assert.equal(legacy.pilot, undefined, "proof without sealed cases is not accepted");
    const legacyReadiness = core.readiness();
    assert.equal(legacyReadiness.ready, false);
    assert.ok(legacyReadiness.reasons.some(reason => /lacks authenticated binding and case-count evidence/.test(reason)), JSON.stringify(legacyReadiness.reasons));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
