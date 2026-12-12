import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configurationModule } from "../packages/host/src/configuration-store.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import type { EvidenceModule } from "../packages/host/src/evidence/types.js";
import { outcomeModule } from "../packages/host/src/outcome-store.js";
import { computeOutcomeCost } from "../packages/host/src/outcome-cost.js";
import { ProviderAccountError, ProviderAccountRegistry } from "../packages/host/src/provider-accounts.js";
import { limitRowFromSession, ProviderLimits, type ProviderLimit, type ProviderLimitEvent } from "../packages/host/src/provider-limits.js";
import { ProviderHeadroomCache, readProviderHeadrooms, readQuotaPoolHeadrooms } from "../packages/host/src/routing-headroom.js";
import { pinRouting } from "../packages/host/src/routing-policy.js";
import { routingStatus } from "../packages/host/src/routing-reads.js";
import { RoutingRecorder } from "../packages/host/src/routing-recorder.js";
import { markPeriodEnded, routingModule, taskDecisions } from "../packages/host/src/routing-store.js";
import { evaluateLaunchAdmissionAsync } from "../packages/host/src/team-diagnostics.js";
import { TeamLauncher, type LauncherHost } from "../packages/host/src/team-launcher.js";
import { limitMatchesMember, matchingMemberLimit, type TeamLineup, type TeamMember, type TeamRun, type TeamTask } from "../packages/host/src/team-types.js";
import type { Manager } from "../packages/host/src/manager.js";
import type { Config } from "../packages/host/src/types.js";
import { UsageService, type UsageSessionRow } from "../packages/host/src/usage-service.js";
import type { UsageRecord } from "../packages/host/src/usage.js";
import {
  providerUsageRevision, quotaPoolUsageRevision, readRecords, readSessions, usageModule, writeRecord, writeSession,
} from "../packages/host/src/usage-store.js";
import type { QuotaSnapshot } from "../packages/host/src/wave-p0-types.js";

const NOW = "2026-11-15T12:00:00.000Z";
const HOUR = 3_600_000;
const DAY = 86_400_000;
const PRICES: Config["usage"] extends { prices: infer P } | undefined ? P : never = {
  "openai/gpt-6-astra": { input: 2, output: 8 },
  "anthropic/claude-opus-5-5": { input: 5, output: 25 },
  "anthropic/claude-sonnet": { input: 3, output: 15 },
  "deepseek/deepseek-flash": { input: 1, output: 1 },
};

function makeLineup(withPools = false): TeamLineup {
  return {
    coordinator: { id: "coord", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh" },
    implementers: withPools
      ? [
          { id: "codex-a", label: "Codex Pool A", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "light", accountId: "acct-a", quotaPoolId: "pool-a" },
          { id: "codex-b", label: "Codex Pool B", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "light", accountId: "acct-b", quotaPoolId: "pool-b" },
        ]
      : [
          { id: "codex-a", label: "Codex Main", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "light" },
          { id: "claude-a", label: "Claude Main", provider: "claude", model: "claude-sonnet-4", effort: "high", tier: "light" },
        ],
    integrator: { id: "integ", label: "Integrator", provider: "codex", model: "gpt-6-astra", effort: "high" },
    reviewer: { id: "rev", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh" },
  };
}

function makeTask(id = "task-1"): TeamTask {
  return {
    id,
    title: "Implement change",
    instructions: "Implement the change",
    paths: ["packages/host/src/a.ts"],
    dependsOn: [],
    revision: 1,
    status: "pending",
  };
}

function makeRun(lineup: TeamLineup, routingMode: "auto" | "shadow" = "auto"): TeamRun {
  const routing = pinRouting({ mode: routingMode, points: ["start"] }, "autonomous", lineup, new Date(Date.parse(NOW) - 10 * DAY).toISOString(), false);
  return {
    id: "run-wave-p0",
    projectId: "proj-1",
    provider: "codex",
    lineup,
    routing,
    title: "Wave P0 test run",
    objective: "Verify pool routing",
    parallelism: 2,
    revision: 1,
    status: "implementing",
    createdAt: NOW,
    updatedAt: NOW,
    workspace: "/home/dev/projects/infinite/ws",
    branch: "main",
    baseCommit: "a".repeat(40),
    tasks: [makeTask()],
    members: [],
    decisions: [],
    checks: [],
    steering: [],
    events: [],
    round: 0,
  };
}

function makeMember(run: TeamRun, overrides: Partial<TeamMember> = {}): TeamMember {
  return {
    runId: run.id,
    memberId: randomUUID(),
    revision: run.revision,
    role: "implementer",
    provider: "codex",
    sessionId: randomUUID(),
    title: "implementer: task-1",
    status: "queued",
    cwd: "/home/dev/projects/infinite/ws/m",
    baseCommit: "a".repeat(40),
    prompt: "Implement task-1",
    cursor: 0,
    stopRequestId: randomUUID(),
    taskId: "task-1",
    ...overrides,
  };
}

test("routing headroom and RoutingRecorder work safely when EvidenceStore has no usage module", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-p0-nousage-"));
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: Buffer.alloc(32, 3) });
  try {
    store.register(configurationModule());
    store.register(outcomeModule({ now: () => NOW }));
    store.register(routingModule());
    store.write(tx => {
      markPeriodEnded(tx, "proj-1", new Date(Date.parse(NOW) - 10 * DAY).toISOString(), NOW);
    });

    const events: ProviderLimitEvent[] = [
      { provider: "codex", limit: "usage", detectedAt: new Date(Date.parse(NOW) - 5 * DAY).toISOString(), resetsAt: new Date(Date.parse(NOW) - 5 * DAY + 5 * HOUR).toISOString(), sessionId: "s1", quotaPoolId: "pool-a", accountId: "acct-a" },
      { provider: "codex", limit: "usage", detectedAt: new Date(Date.parse(NOW) - 2 * DAY).toISOString(), resetsAt: new Date(Date.parse(NOW) - 2 * DAY + 5 * HOUR).toISOString(), sessionId: "s2", quotaPoolId: "pool-a", accountId: "acct-a" },
    ];

    const cache = new ProviderHeadroomCache();
    store.read(db => {
      assert.equal(providerUsageRevision(db, "codex"), "0");
      assert.equal(quotaPoolUsageRevision(db, "pool-a", ["acct-a"]), "0,0");
      assert.equal(cache.read(db, ["codex"], new Set(), events, PRICES, NOW).get("codex")?.basis, "unestimated");
      assert.equal(
        cache.readQuotaPools(db, [{ quotaPoolId: "pool-a", provider: "codex", accountIds: ["acct-a"] }], new Set(), events, PRICES, NOW).get("pool-a")?.basis,
        "unestimated",
      );
      assert.equal(readProviderHeadrooms(db, ["codex"], new Set(), events, PRICES, NOW).get("codex")?.basis, "unestimated");
      assert.equal(
        readQuotaPoolHeadrooms(db, [{ quotaPoolId: "pool-a", provider: "codex", accountIds: ["acct-a"] }], new Set(), events, PRICES, NOW).get("pool-a")?.basis,
        "unestimated",
      );
    });

    const lineup = makeLineup(true);
    const recorder = new RoutingRecorder({ store, now: () => NOW, clock: () => 100 });
    recorder.refreshHeadrooms(lineup, events, PRICES);
    const run = makeRun(lineup, "auto");
    const task = run.tasks[0]!;
    const chosen = recorder.applyStart({
      run,
      task,
      publishHeads: false,
      entryTools: false,
      objectiveDigest: { digest: "obj-1", version: 1 },
      codeMode: false,
      featureMap: undefined,
      limited: new Set(),
      limitHistory: events,
      prices: PRICES,
    });
    assert.ok(chosen);
    assert.equal(task.routing?.by, "router");
    store.read(db => {
      assert.equal(taskDecisions(db, run.id, task.id).rows.length, 1);
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usageModule upgrades genuine v2 usage_sessions without account_id or quota_pool_id cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-p0-v2-v3-"));
  const dbPath = evidenceDatabasePath(dir);
  const key = randomBytes(32);

  const usageV2: EvidenceModule = {
    name: "usage",
    version: 2,
    readVersion: 1,
    migrate(tx, from) {
      if (from === 0) {
        tx.exec("CREATE TABLE usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        tx.exec("CREATE TABLE usage_projects (project_ref TEXT PRIMARY KEY, encrypted_project TEXT NOT NULL)");
        tx.exec("CREATE TABLE usage_models (model_ref INTEGER PRIMARY KEY, model_key TEXT NOT NULL UNIQUE, encrypted_model TEXT NOT NULL)");
        tx.exec(`CREATE TABLE usage_sessions (
          session_id TEXT PRIMARY KEY, provider TEXT NOT NULL,
          project_ref TEXT NOT NULL REFERENCES usage_projects(project_ref),
          created_at TEXT NOT NULL, last_active_at TEXT,
          coverage TEXT NOT NULL, coverage_reason TEXT, journaled_coverage TEXT, journaled_reason TEXT, final_drain TEXT,
          run_id TEXT, member_id TEXT, revision INTEGER, role TEXT, task_key TEXT,
          profile_id TEXT, purpose TEXT, config_id TEXT,
          journal_cursor INTEGER NOT NULL DEFAULT 0, records_seen INTEGER NOT NULL DEFAULT 0,
          records_refused INTEGER NOT NULL DEFAULT 0, exited INTEGER NOT NULL DEFAULT 0
        )`);
        tx.exec(`CREATE TABLE usage_records (
          record_key TEXT PRIMARY KEY, provider TEXT NOT NULL,
          session_id TEXT NOT NULL REFERENCES usage_sessions(session_id),
          completed_at TEXT NOT NULL, model_ref INTEGER NOT NULL REFERENCES usage_models(model_ref), model_source TEXT NOT NULL,
          input INTEGER NOT NULL, output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
          cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL DEFAULT 0,
          reported_cost REAL NOT NULL DEFAULT 0, secondary INTEGER NOT NULL DEFAULT 0
        )`);
        tx.exec(`CREATE TABLE usage_briefings (
          briefing_key TEXT PRIMARY KEY, project_ref TEXT NOT NULL REFERENCES usage_projects(project_ref), at TEXT NOT NULL,
          model_ref INTEGER REFERENCES usage_models(model_ref), model_source TEXT,
          input INTEGER, output INTEGER, reasoning INTEGER, cache_read INTEGER, cache_write INTEGER, reported_cost REAL
        )`);
        tx.exec("CREATE INDEX usage_sessions_by_member ON usage_sessions (run_id, member_id)");
        tx.exec("CREATE INDEX usage_sessions_by_project ON usage_sessions (project_ref)");
        tx.exec("CREATE INDEX usage_records_by_session_time ON usage_records (session_id, completed_at)");
        tx.exec("CREATE INDEX usage_records_by_time ON usage_records (completed_at)");
        tx.exec("CREATE INDEX usage_records_by_model ON usage_records (model_ref)");
        tx.exec("CREATE INDEX usage_briefings_by_model ON usage_briefings (model_ref)");
        tx.exec("CREATE INDEX usage_briefings_by_time ON usage_briefings (at)");
        tx.exec("CREATE INDEX usage_briefings_by_project_time ON usage_briefings (project_ref, at)");
        tx.exec("CREATE INDEX usage_sessions_by_provider ON usage_sessions (provider)");
        tx.exec("CREATE INDEX usage_sessions_by_task ON usage_sessions (run_id, task_key, revision)");
      }
    },
    counts: () => ({}),
  };

  const store1 = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
  try {
    store1.register(usageV2);
    store1.write(tx => {
      const projectRef = tx.index("project", "proj-legacy");
      tx.run("INSERT INTO usage_projects (project_ref, encrypted_project) VALUES (?, ?)", projectRef, tx.seal("usage_projects", projectRef, "proj-legacy"));
      const modelKey = tx.index("model", "openai\u0000gpt-6-astra");
      const modelRef = tx.run("INSERT INTO usage_models (model_key, encrypted_model) VALUES (?, ?)", modelKey, tx.seal("usage_models", modelKey, { providerId: "openai", modelId: "gpt-6-astra" })).lastInsertRowid;
      tx.run("INSERT INTO usage_meta (key, value) VALUES ('usage-rev', '1')");
      tx.run(
        "INSERT INTO usage_sessions (session_id, provider, project_ref, created_at, coverage, journal_cursor, records_seen, records_refused, exited) VALUES (?, ?, ?, ?, ?, 1, 1, 0, 1)",
        "sess-v2", "codex", projectRef, "2026-11-10T10:00:00.000Z", "complete",
      );
      tx.run(
        "INSERT INTO usage_records (record_key, provider, session_id, completed_at, model_ref, model_source, input, output, reasoning, cache_read, cache_write, cache_write_1h, reported_cost, secondary) VALUES (?, ?, ?, ?, ?, 'reported', 100, 50, 0, 0, 0, 0, 0, 0)",
        "rec-v2", "codex", "sess-v2", "2026-11-10T10:05:00.000Z", modelRef,
      );
    });
  } finally {
    store1.close();
  }

  const store2 = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
  try {
    store2.register(usageModule);
    assert.equal(store2.status().modules.usage, "ready");
    const beforeRev = store2.read(db => quotaPoolUsageRevision(db, "pool-a", ["acct-a"]));
    assert.equal(beforeRev, "0,0");
    store2.write(tx => {
      writeSession(tx, { sessionId: "sess-v3", provider: "codex", projectId: "proj-v3", createdAt: NOW, accountId: "acct-a", quotaPoolId: "pool-a" }, {
        coverage: "complete", cursor: 1, seen: 1, refused: 0, exited: true,
      });
      writeRecord(tx, "sess-v3", {
        provider: "codex", providerId: "openai", modelId: "gpt-6-astra", messageId: "m1", partId: "p1",
        modelSource: "reported", completedAt: NOW, tokens: { input: 200, output: 40, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, reportedCost: 0,
      });
    });
    store2.read(db => {
      const schema = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_sessions'")?.sql ?? "";
      assert.match(schema, /\baccount_id\b/);
      assert.match(schema, /\bquota_pool_id\b/);
      const sessions = readSessions(db);
      assert.equal(sessions.length, 2);
      const legacy = sessions.find(s => s.sessionId === "sess-v2")!;
      assert.equal(legacy.projectId, "proj-legacy");
      assert.equal(legacy.accountId, undefined);
      const scoped = sessions.find(s => s.sessionId === "sess-v3")!;
      assert.equal(scoped.accountId, "acct-a");
      assert.equal(scoped.quotaPoolId, "pool-a");
      assert.equal(readRecords(db, {}).length, 2);
      const afterRev = quotaPoolUsageRevision(db, "pool-a", ["acct-a"]);
      assert.notEqual(afterRev, beforeRev);
      assert.equal(afterRev, "1,1");
    });
  } finally {
    store2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pool-scoped limits hold pinned pool A, resolve session scopes, and isolate pool B recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-p0-limits-pool-"));
  const key = randomBytes(32);
  try {
    const limits = new ProviderLimits(join(dir, "provider-limits.sealed"), key);
    limits.setConfiguredPools({ codex: ["codex:pool-a", "codex:pool-b"] });

    limits.observe({ provider: "codex", limit: "usage", detectedAt: "2026-11-15T10:00:00.000Z", sessionId: "legacy-s", confidence: "corroborated" });
    limits.observe({ provider: "codex", limit: "usage", detectedAt: "2026-11-15T10:01:00.000Z", resetsAt: "2026-11-15T14:00:00.000Z", sessionId: "pool-a-s", accountId: "acct-a", quotaPoolId: "pool-a", confidence: "corroborated" });

    await limits.reconcile(
      {
        events: (id, after) => {
          if (id === "pool-b-s" && after === 0) {
            return { events: [{ at: "2026-11-15T10:02:00.000Z", data: { kind: "turn-end", source: "protocol", provider: "codex" } }], cursor: 1, more: false };
          }
          if (id === "legacy-s" && after === 0) {
            return { events: [{ at: "2026-11-15T10:02:30.000Z", data: { kind: "turn-end", source: "protocol", provider: "codex" } }], cursor: 1, more: false };
          }
          return { events: [], cursor: after, more: false };
        },
      },
      [
        limitRowFromSession({ id: "pool-b-s", provider: "codex", teamModelProfile: { accountId: "acct-b", quotaPoolId: "pool-b" }, attention: {} }),
        { id: "legacy-s", provider: "codex", attention: {} },
      ],
      new Date("2026-11-15T10:03:00.000Z"),
    );

    const checkNow = new Date("2026-11-15T10:03:00.000Z");
    assert.equal(limits.isPoolLimited("codex", "pool-a", "acct-a", checkNow), true);
    assert.equal(limits.isPoolLimited("codex", "pool-b", "acct-b", checkNow), false);
    assert.equal(limits.active(checkNow).length, 0);
    assert.equal(limits.activePoolLimits(checkNow).length, 1);

    const lineup = makeLineup(true);
    const run = makeRun(lineup, "shadow");
    const memberA = makeMember(run, { modelProfile: lineup.implementers[0], status: "queued" });
    const memberB = makeMember(run, { modelProfile: lineup.implementers[1], status: "queued" });
    run.members.push(memberA, memberB);

    const activePoolLimits: ProviderLimit[] = limits.activePoolLimits(checkNow);
    const limitedScopes = limits.limitedScopes(checkNow);
    assert.equal(limitMatchesMember(activePoolLimits[0]!, "codex", memberA.modelProfile), true);
    assert.equal(limitMatchesMember(activePoolLimits[0]!, "codex", memberB.modelProfile), false);
    assert.ok(matchingMemberLimit(activePoolLimits, "codex", memberA.modelProfile));
    assert.equal(matchingMemberLimit(activePoolLimits, "codex", memberB.modelProfile), undefined);

    const gateA = await evaluateLaunchAdmissionAsync(run, memberA, activePoolLimits, limitedScopes, "slots full", () => {}, { checkSessionSlotFull: async () => false });
    assert.equal(gateA.proceed, false);
    assert.equal(memberA.pendingLimit, true);

    const gateB = await evaluateLaunchAdmissionAsync(run, memberB, activePoolLimits, limitedScopes, "slots full", () => {}, { checkSessionSlotFull: async () => false });
    assert.equal(gateB.proceed, true);
    assert.equal(memberB.pendingLimit, undefined);

    const stored = { run, fingerprint: "fp", prepared: true, receipts: {} };
    const defaultMember = makeMember(run, {
      sessionId: "default-session-1",
      modelProfile: { id: "codex-default", label: "Codex Default", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "light" },
    });
    const fakeHost = {
      config: { stateDir: dir, projects: [], maxSessions: 4 } as unknown as Config,
      manager: {
        meta: (id: string) => id === "default-session-1"
          ? { fingerprint: "fp", session: { id, accountId: "acct-b", quotaPoolId: "pool-b" } }
          : (() => { throw new Error("missing"); })(),
      } as unknown as Manager,
      limits,
      records: new Map([[run.id, stored]]),
      readPool: { findMemberStep: () => undefined, findScoutTask: () => undefined },
      searchRuntime: { admitTaskSearch: () => {}, refuseChallengerLaunch: () => false },
      intentChecks: { failed: () => false },
      verdicts: { failed: () => false },
      replays: { end: () => {} },
      stopBackoff: { clear: () => {} },
      stopped: async () => ({ status: "exited", seq: 1, screen: "", attention: { state: "exited", since: NOW, now: NOW, lastActivityAt: NOW, hooks: "none", source: "process" } }),
      memberStopped: () => false,
      block: () => {},
      save: () => {},
      event: () => {},
      operation: () => {},
      assertRunPath: () => {},
      assertBudget: () => {},
      currentDate: () => checkNow,
      options: undefined,
    } as unknown as LauncherHost;

    const launcher = new TeamLauncher(fakeHost);
    await launcher.switchLimitedMember(stored as never, defaultMember, {
      kind: "provider-limit",
      limit: "usage",
      confidence: "corroborated",
      message: "hit limit",
      source: "screen",
      provider: "codex",
      at: "2026-11-15T10:04:00.000Z",
      resetsAt: "2026-11-15T12:00:00.000Z",
      seq: 2,
    });

    const afterSwitch = new Date("2026-11-15T10:05:00.000Z");
    assert.equal(limits.isPoolLimited("codex", "pool-b", "acct-b", afterSwitch), true);
    assert.equal(limits.active(afterSwitch).length, 1);
    assert.equal(limits.activePoolLimits(afterSwitch).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RoutingRecorder caches QuotaSnapshots per pool and routes away from limited pool A onto free pool B", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-p0-pool-routing-"));
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: Buffer.alloc(32, 9) });
  try {
    store.register(configurationModule());
    store.register(outcomeModule({ now: () => NOW }));
    store.register(routingModule());
    store.register(usageModule);
    store.write(tx => {
      markPeriodEnded(tx, "proj-1", new Date(Date.parse(NOW) - 10 * DAY).toISOString(), NOW);
    });

    const lineup = makeLineup(true);
    const snapshots: QuotaSnapshot[] = [
      {
        quotaPoolId: "pool-a",
        provider: "codex",
        label: "Pool A",
        accountIds: ["acct-a"],
        status: "limited",
        source: "provider",
        windows: [{ id: "w1", kind: "session", label: "5h", usedPercent: 100, remainingPercent: 0 }],
        fetchedAt: NOW,
        staleAfterMs: 300_000,
      },
      {
        quotaPoolId: "pool-b",
        provider: "codex",
        label: "Pool B",
        accountIds: ["acct-b"],
        status: "available",
        source: "provider",
        windows: [{ id: "w1", kind: "session", label: "5h", usedPercent: 10, remainingPercent: 90 }],
        fetchedAt: NOW,
        staleAfterMs: 300_000,
      },
    ];

    const recorder = new RoutingRecorder({ store, now: () => NOW, clock: () => 50 });
    recorder.refreshHeadrooms(lineup, [], PRICES, snapshots);
    assert.equal(recorder.quotaPools["pool-a"]?.basis, "limited");
    assert.equal(recorder.quotaPools["pool-a"]?.headroom, 0);
    assert.equal(recorder.quotaPools["pool-b"]?.basis, "provider");
    assert.equal(recorder.quotaPools["pool-b"]?.headroom, 0.9);

    const run = makeRun(lineup, "auto");
    const task = run.tasks[0]!;
    const chosen = recorder.applyStart({
      run,
      task,
      publishHeads: false,
      entryTools: false,
      objectiveDigest: { digest: "obj-2", version: 1 },
      codeMode: false,
      featureMap: undefined,
      limited: new Set(),
      limitHistory: [],
      prices: PRICES,
    });
    assert.equal(chosen?.id, "codex-b");
    assert.equal(task.routing?.profileId, "codex-b");
    assert.equal(task.routing?.by, "router");

    const pressureSnapshots: QuotaSnapshot[] = [
      {
        quotaPoolId: "pool-a",
        provider: "codex",
        label: "Pool A",
        accountIds: ["acct-a"],
        status: "available",
        source: "provider",
        windows: [{ id: "w1", kind: "session", label: "5h", usedPercent: 90, remainingPercent: 10 }],
        fetchedAt: NOW,
        staleAfterMs: 300_000,
      },
      {
        quotaPoolId: "pool-b",
        provider: "codex",
        label: "Pool B",
        accountIds: ["acct-b"],
        status: "available",
        source: "provider",
        windows: [{ id: "w1", kind: "session", label: "5h", usedPercent: 10, remainingPercent: 90 }],
        fetchedAt: NOW,
        staleAfterMs: 300_000,
      },
    ];
    recorder.refreshHeadrooms(lineup, [], PRICES, pressureSnapshots);
    assert.equal(recorder.quotaPools["pool-a"]?.pressure, 0.8);
    assert.equal(recorder.quotaPools["pool-b"]?.pressure, 0);

    const run2 = { ...makeRun(lineup, "auto"), id: "run-wave-p0-pressure", tasks: [makeTask("task-pressure")] };
    const chosenByPressure = recorder.applyStart({
      run: run2,
      task: run2.tasks[0]!,
      publishHeads: false,
      entryTools: false,
      objectiveDigest: { digest: "obj-pressure", version: 1 },
      codeMode: false,
      featureMap: undefined,
      limited: new Set(),
      limitHistory: [],
      prices: PRICES,
    });
    assert.equal(chosenByPressure?.id, "codex-b");
    store.read(db => {
      const candidates = taskDecisions(db, run2.id, "task-pressure").rows[0]?.payload?.candidates ?? [];
      assert.equal(candidates.find(c => c.profileId === "codex-a")?.pressure, 0.8);
      assert.equal(candidates.find(c => c.profileId === "codex-b")?.pressure, 0);
    });

    const status = routingStatus(store, {
      projectId: "proj-1",
      saved: { mode: "auto", points: ["start"] },
      autonomy: "autonomous",
      lineup,
      publishHeads: false,
      entryTools: false,
      objectiveDigest: { digest: "obj-pressure", version: 1 },
      codeMode: false,
      now: NOW,
      quotaSnapshots: pressureSnapshots,
    });
    assert.equal(status.quotaPools?.["pool-a"]?.pressure, 0.8);
    assert.equal(status.quotaPools?.["pool-b"]?.pressure, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("implicit account/instance pool resolution holds admission on exhausted pool, rejects pool-instance mismatch, and honors session scope precedence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-p0-implicit-scope-"));
  const key = randomBytes(32);
  try {
    const config = {
      stateDir: dir,
      projects: [{ id: "proj-1", name: "Proj 1", path: dir }],
      agents: {},
      maxSessions: 4,
      providerAccounts: {
        accounts: [
          { id: "acct-a", provider: "codex", label: "Codex A", kind: "subscription", quotaPoolId: "pool-a", enabled: true },
          { id: "acct-b", provider: "codex", label: "Codex B", kind: "subscription", quotaPoolId: "pool-b", enabled: true },
        ],
        instances: [
          { id: "inst-a", provider: "codex", label: "Inst A", accountId: "acct-a", quotaPoolId: "pool-a", enabled: true, default: true },
          { id: "inst-b", provider: "codex", label: "Inst B", accountId: "acct-b", quotaPoolId: "pool-b", enabled: true, default: false },
        ],
        continuations: [],
        quotaPools: [],
      },
    } as unknown as Config;

    const registry = new ProviderAccountRegistry(config, key);
    assert.deepEqual(registry.peekQuotaScope({ provider: "codex", accountId: "acct-a" }), {
      accountId: "acct-a",
      providerInstanceId: "inst-a",
      quotaPoolId: "pool-a",
    });
    assert.throws(
      () => registry.resolveLaunchSelection({ provider: "codex", providerInstanceId: "inst-b", quotaPoolId: "pool-a" }),
      (error: unknown) => error instanceof ProviderAccountError && error.status === 400 && error.code === "pool-instance-mismatch",
    );

    const limits = new ProviderLimits(join(dir, "provider-limits.sealed"), key);
    limits.setConfiguredPools({ codex: ["codex:pool-a", "codex:pool-b"] });
    limits.observe({ provider: "codex", limit: "usage", detectedAt: "2026-11-15T11:00:00.000Z", resetsAt: "2026-11-15T15:00:00.000Z", sessionId: "sess-limit-a", accountId: "acct-a", quotaPoolId: "pool-a", confidence: "corroborated" });

    const implicitProfile = { id: "codex-a-only", label: "Codex A Account Only", provider: "codex" as const, model: "gpt-6-astra", effort: "xhigh" as const, tier: "light" as const, accountId: "acct-a" };
    const lineup: TeamLineup = {
      coordinator: { id: "coord", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh" },
      implementers: [implicitProfile],
      integrator: { id: "integ", label: "Integrator", provider: "codex", model: "gpt-6-astra", effort: "high" },
      reviewer: { id: "rev", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh" },
    };
    const run = makeRun(lineup, "shadow");
    run.tasks[0]!.agentProfileId = "codex-a-only";
    const stored = { run, fingerprint: "fp", prepared: true, receipts: {} };
    let launches = 0;

    const fakeHost = {
      config,
      manager: {
        hostLoad: { held: () => undefined },
        list: async () => [],
        createTeamSession: async () => { launches++; throw new Error("should not launch"); },
        meta: (id: string) => id === "sess-actual-b"
          ? { fingerprint: "fp", session: { id, accountId: "acct-b", quotaPoolId: "pool-b" } }
          : (() => { throw new Error("missing"); })(),
      } as unknown as Manager,
      limits,
      records: new Map([[run.id, stored]]),
      readPool: { findMemberStep: () => undefined, findScoutTask: () => undefined },
      searchRuntime: { admitTaskSearch: () => {}, refuseChallengerLaunch: () => false },
      intentChecks: { failed: () => false },
      verdicts: { failed: () => false },
      replays: { end: () => {}, launchBlocked: () => false },
      stopBackoff: { clear: () => {} },
      entryQueue: { add: () => {} },
      publicationGate: () => false,
      hasLaunch: () => false,
      stopped: async () => ({ status: "exited", seq: 1, screen: "", attention: { state: "exited", since: NOW, now: NOW, lastActivityAt: NOW, hooks: "none", source: "process" } }),
      memberStopped: () => false,
      block: () => {},
      save: () => {},
      event: () => {},
      operation: () => {},
      assertRunPath: () => {},
      assertBudget: () => {},
      permissionRecoveryHistory: () => [],
      publishHeadsEnabled: () => false,
      currentDate: () => new Date("2026-11-15T11:05:00.000Z"),
      options: undefined,
    } as unknown as LauncherHost;

    const launcher = new TeamLauncher(fakeHost);
    const created = launcher.newMember(run, "implementer", join(dir, "ws"), "a".repeat(40), "task-1");
    assert.equal(created.pendingLimit, true);
    assert.equal(created.modelProfile?.quotaPoolId, "pool-a");

    const rawMember = makeMember(run, { modelProfile: { ...implicitProfile }, status: "queued" });
    run.members.push(rawMember);
    await launcher.launch(stored as never, rawMember);
    assert.equal(launches, 0);
    assert.equal(rawMember.pendingLimit, true);
    assert.equal(rawMember.modelProfile?.quotaPoolId, "pool-a");

    const mismatchedMember = makeMember(run, {
      sessionId: "sess-actual-b",
      modelProfile: { id: "codex-a-only", label: "Codex A", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "light", accountId: "acct-a", quotaPoolId: "pool-a" },
    });
    await launcher.switchLimitedMember(stored as never, mismatchedMember, {
      kind: "provider-limit",
      limit: "usage",
      confidence: "corroborated",
      message: "hit limit",
      source: "screen",
      provider: "codex",
      at: "2026-11-15T11:06:00.000Z",
      resetsAt: "2026-11-15T15:00:00.000Z",
      seq: 2,
    });
    assert.equal(limits.isPoolLimited("codex", "pool-b", "acct-b", new Date("2026-11-15T11:07:00.000Z")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode subscription account in providerAccounts reports 0 metered spend in summary and spendWindow while preserving plansUsd and tokens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-p0-oc-sub-"));
  const key = randomBytes(32);
  let store = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: key });

  const completedAt = "2026-11-15T11:30:00.000Z";
  const nowMs = Date.parse(NOW);
  const subRecord: UsageRecord = {
    provider: "opencode",
    providerId: "anthropic",
    modelId: "claude-sonnet",
    messageId: "msg-sub-1",
    partId: "part-1",
    modelSource: "reported",
    completedAt,
    tokens: { input: 1_000_000, output: 100_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    reportedCost: 4.5,
  };
  const meteredRecord: UsageRecord = {
    provider: "opencode",
    providerId: "deepseek",
    modelId: "deepseek-flash",
    messageId: "msg-metered-1",
    partId: "part-1",
    modelSource: "reported",
    completedAt,
    tokens: { input: 1_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    reportedCost: 1,
  };

  try {
    const config = {
      stateDir: dir,
      usage: {
        prices: {
          "anthropic/claude-sonnet": { input: 3, output: 15 },
          "deepseek/deepseek-flash": { input: 1, output: 1 },
        },
        budgets: {},
        accounts: {},
      },
      providerAccounts: {
        accounts: [
          { id: "oc-sub", provider: "opencode", label: "OpenCode Pro", kind: "subscription", quotaPoolId: "oc-pool", planUsd: 20, enabled: true },
          { id: "deepseek", provider: "opencode", label: "Colliding OpenCode", kind: "subscription", quotaPoolId: "oc-pool-2", planUsd: 0, enabled: true },
        ],
        instances: [],
        continuations: [],
        quotaPools: [],
      },
    } as unknown as Config;

    let includeMetered = false;
    const subRow = { id: "sess-oc-sub", provider: "opencode", projectId: "proj-sub", createdAt: completedAt, status: "exited", runtime: { nativeUi: "opencode" }, accountId: "oc-sub", quotaPoolId: "oc-pool" };
    const meteredRow = { id: "sess-oc-metered", provider: "opencode", projectId: "proj-metered", createdAt: completedAt, status: "exited", runtime: { nativeUi: "opencode" } };
    const manager = {
      list: () => (includeMetered ? [subRow, meteredRow] : [subRow]),
      events: (id: string) => ({
        events: [{ seq: 1, at: completedAt, type: "usage", data: id === "sess-oc-sub" ? subRecord : meteredRecord }],
        cursor: 1,
        more: false,
      }),
    } as unknown as Manager;

    const usage = new UsageService(config, key, manager, store, { now: () => nowMs });
    usage.useProviderAccounts(() => ({
      accounts: [
        { id: "oc-sub", provider: "opencode", label: "OpenCode Pro", kind: "subscription", quotaPoolId: "oc-pool", continuationId: "oc-cont", bindingVersion: 1, enabled: true, planUsd: 20 },
        { id: "deepseek", provider: "opencode", label: "Colliding OpenCode", kind: "subscription", quotaPoolId: "oc-pool-2", continuationId: "oc-cont-2", bindingVersion: 1, enabled: true, planUsd: 0 },
      ],
      quotaPools: [],
    }));

    await usage.tick([subRow as unknown as UsageSessionRow]);

    const summary = usage.summary(new Date(nowMs));
    assert.equal(summary.month.plansUsd, 20);
    assert.equal(summary.month.spent.usd, 0);
    assert.equal(summary.providers.opencode.spent?.cost, 0);
    assert.equal(summary.providers.opencode.recorded.tokens.input, 1_000_000);
    assert.equal(summary.providers.opencode.recorded.tokens.output, 100_000);
    const subAcct = summary.accounts.find(account => account.id === "oc-sub");
    assert.equal(subAcct?.kind, "subscription");
    assert.equal(subAcct?.planUsd, 20);

    const fuseSub = usage.spendWindow({ scope: "project", projectId: "proj-sub", sinceMs: nowMs - DAY, now: nowMs });
    assert.equal(fuseSub.available, true);
    assert.equal(fuseSub.spentUsd, 0);
    assert.equal(fuseSub.tokens, 1_100_000);
    assert.ok(fuseSub.listUsd > 4);
    assert.equal(fuseSub.unmeasuredSpentSessions ?? 0, 0);

    const sessUsage = usage.session("sess-oc-sub");
    assert.equal(sessUsage.measured, true);
    if (sessUsage.measured) {
      assert.equal(sessUsage.cost, 0);
      assert.ok((sessUsage.list?.usd ?? 0) > 4);
    }

    const dailySub = usage.daily({ days: 1, projectId: "proj-sub", now: new Date(nowMs) });
    assert.ok(dailySub.accounts.includes("oc-sub"));
    assert.equal(dailySub.days[0]?.usd, 0);

    includeMetered = true;
    await usage.tick([subRow as unknown as UsageSessionRow, meteredRow as unknown as UsageSessionRow]);

    const summaryMixed = usage.summary(new Date(nowMs));
    assert.equal(summaryMixed.month.plansUsd, 20);
    assert.equal(summaryMixed.month.spent.usd, 0.001);
    const fuseHost = usage.spendWindow({ scope: "host", sinceMs: nowMs - DAY, now: nowMs });
    assert.equal(fuseHost.spentUsd, 0.001);

    store.read(db => {
      const boundOutcome = computeOutcomeCost(db, { runId: "r-sub", memberId: "m-sub", sessionId: "sess-oc-sub", provider: "opencode" }, config.usage!.prices);
      assert.equal(boundOutcome.costCoverage, "complete");
      assert.equal(boundOutcome.tokens, 1_100_000);
      assert.equal(boundOutcome.spentUsd, 0);
      assert.ok((boundOutcome.listUsd ?? 0) > 4);

      const unboundOutcome = computeOutcomeCost(
        db,
        { runId: "r-metered", memberId: "m-metered", sessionId: "sess-oc-metered", provider: "opencode" },
        config.usage!.prices,
        { usageAccounts: config.usage!.accounts, providerSubscriptionIds: new Set(["oc-sub", "deepseek"]) },
      );
      assert.equal(unboundOutcome.costCoverage, "complete");
      assert.equal(unboundOutcome.spentUsd, 0.001);
      assert.equal(unboundOutcome.listUsd, 0.001);
    });

    store.close();
    store = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: key });
    const usageFromConfigOnly = new UsageService(config, key, manager, store, { now: () => nowMs });
    assert.equal(usageFromConfigOnly.summary(new Date(nowMs)).month.plansUsd, 20);
    assert.equal(usageFromConfigOnly.summary(new Date(nowMs)).month.spent.usd, 0.001);
    assert.equal(usageFromConfigOnly.spendWindow({ scope: "project", projectId: "proj-sub", sinceMs: nowMs - DAY, now: nowMs }).spentUsd, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
