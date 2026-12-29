import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { Worker } from "node:worker_threads";
import headless from "@xterm/headless";
import { configurationModule } from "../packages/host/src/configuration-store.js";
import { ComparisonPass } from "../packages/host/src/eval-comparison.js";
import { comparisonStats, type StatTask } from "../packages/host/src/eval-stats.js";
import { evalCorpusModule } from "../packages/host/src/eval-store.js";
import { configRef, TRIAL_HARNESS_VERSION, trialPromptVersion } from "../packages/host/src/eval-trial-rules.js";
import { clearTrialSession, evalTrialsModule, finishTrial, insertTrial, startTrial } from "../packages/host/src/eval-trial-store.js";
import type { TrialJobPayload } from "../packages/host/src/eval-types.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { FuseService } from "../packages/host/src/fuse/service.js";
import { createFuseSpendReader } from "../packages/host/src/fuse/usage-reader.js";
import { Manager } from "../packages/host/src/manager.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { TeamSaveTracker } from "../packages/host/src/team-activity.js";
import { teamListItem } from "../packages/host/src/team-list.js";
import type { TeamMember, TeamRun, TeamTask } from "../packages/host/src/team-types.js";
import { TeamViews } from "../packages/host/src/team-views.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Config, Session } from "../packages/host/src/types.js";
import { UsageService } from "../packages/host/src/usage-service.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { CONFIG_A, NOW, PROJECT, seedJob, seedTasks } from "../tests/fixtures/eval-comparison.js";

const COUNTS = [4, 16, 64, 128] as const;
const milliseconds = (value: number) => Number(value.toFixed(4));

function benchConfig(dir: string): Config {
  return {
    port: 0, origin: "http://127.0.0.1:4780", browserSessions: true,
    stateDir: join(dir, "state"), runDir: join(dir, "run"), keyFile: join(dir, "key"),
    environment: "local", enableDemo: false, maxSessions: 100, tokens: [],
    projects: [{ id: "bench", name: "Bench", path: join(dir, "repo") }], agents: {},
    attention: { idleAfterMs: 20000, limitConfirmMs: 30000, hooks: { claude: true, codex: false } },
  };
}

function makeSession(index: number, projectPath: string): Session {
  const id = randomUUID();
  return {
    id,
    provider: "codex",
    title: `Bench session ${index}`,
    projectId: "bench",
    cwd: projectPath,
    createdAt: "2026-12-30T00:00:00.000Z",
    status: "exited",
    contextVersion: 1,
    context: "",
    initialPrompt: "Benchmark prompt",
  };
}

async function benchManagerList() {
  const results: Record<number, { listMs: number; unreadableMs: number; admissionBurstMs: number }> = {};
  for (const n of COUNTS) {
    const dir = mkdtempSync(join(tmpdir(), `bench-mgr-${n}-`));
    try {
      const config = benchConfig(dir);
      const { stateDir, runDir } = config;
      const projectPath = config.projects[0].path;
      mkdirSync(join(stateDir, "sessions"), { recursive: true, mode: 0o700 });
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      mkdirSync(projectPath, { recursive: true, mode: 0o700 });
      const key = randomBytes(32);
      for (let i = 0; i < n; i += 1) {
        const session = makeSession(i, projectPath);
        const sdir = join(stateDir, "sessions", session.id);
        mkdirSync(sdir, { recursive: true, mode: 0o700 });
        writeSealed(join(sdir, "meta.sealed"), key, `${session.id}:meta`, { session, fingerprint: "f".repeat(64) });
        writeSealed(join(sdir, "status.sealed"), key, `${session.id}:status`, {
          status: "exited",
          seq: 10,
          screen: "",
          attention: { state: "exited", since: session.createdAt, source: "lifecycle", now: "Exited", lastActivityAt: session.createdAt, hooks: "none", hookErrors: 0, sawTurnEnd: true },
          control: null,
          exitCode: 0,
        });
      }
      const manager = new Manager(config, key);
      await manager.list();
      const t0 = performance.now();
      for (let r = 0; r < 5; r += 1) await manager.list();
      const listMs = (performance.now() - t0) / 5;
      const t1 = performance.now();
      for (let r = 0; r < 5; r += 1) await manager.unreadableActiveStates();
      const unreadableMs = (performance.now() - t1) / 5;
      const t2 = performance.now();
      for (let r = 0; r < 8; r += 1) {
        await manager.list({ admission: true });
        await manager.unreadableActiveStates();
      }
      const admissionBurstMs = performance.now() - t2;
      results[n] = {
        listMs: Number(listMs.toFixed(2)),
        unreadableMs: Number(unreadableMs.toFixed(2)),
        admissionBurstMs: Number(admissionBurstMs.toFixed(2)),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return results;
}

function makeStoredRun(memberCount: number, projectPath: string): Stored {
  const now = "2026-12-30T00:00:00.000Z";
  const runId = randomUUID();
  const tasks: TeamTask[] = [];
  const members: TeamMember[] = [];
  for (let i = 0; i < memberCount; i += 1) {
    const taskId = `task-${i}`;
    const memberId = randomUUID();
    tasks.push({
      id: taskId,
      title: `Task ${i}`,
      instructions: `Implement slice ${i} with clean boundaries.`,
      paths: [`src/mod-${i}.ts`],
      dependsOn: [],
      status: i % 3 === 0 ? "integrated" : i % 3 === 1 ? "running" : "pending",
      memberId,
      revision: 1,
    });
    members.push({
      runId, memberId,
      cursor: 0,
      stopRequestId: randomUUID(),
      sessionId: randomUUID(),
      role: i === 0 ? "project-manager" : i % 4 === 0 ? "scout" : "implementer",
      revision: 1,
      title: `Member ${i}`,
      status: i % 3 === 0 ? "stopped" : "running",
      taskId,
      provider: "codex",
      cwd: projectPath,
      baseCommit: "a".repeat(40),
      startedAt: now,
      lastActivityAt: now,
      prompt: `Prompt payload for member ${i} `.repeat(40),
    });
  }
  const run: TeamRun = {
    id: runId,
    projectId: "bench",
    provider: "codex",
    title: `Benchmark run (${memberCount})`,
    objective: "Measure save and view projection scaling",
    status: "implementing",
    revision: 1,
    parallelism: 4,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    workspace: projectPath,
    branch: "infinite/team/bench",
    baseCommit: "a".repeat(40),
    headCommit: "a".repeat(40),
    tasks,
    members,
    decisions: [],
    checks: [],
    steering: [],
    events: Array.from({ length: 40 }, (_, i) => ({ at: now, text: `Event ${i} for run` })),
    round: 0,
  };
  return { run, fingerprint: "b".repeat(64), receipts: {}, prepared: true };
}

function benchTeamSaveAndViews() {
  const results: Record<number, {
    noopSaveMs: number; dirtySaveMs: number; sealedBytes: number; viewMs: number; listJsonBytes: number;
    cachedViewMs: number; mutatedViewMs: number; cachedListItemMs: number; mutatedListItemMs: number;
  }> = {};
  for (const n of COUNTS) {
    const dir = mkdtempSync(join(tmpdir(), `bench-team-${n}-`));
    try {
      const key = randomBytes(32);
      const stored = makeStoredRun(n, dir);
      const file = join(dir, `${stored.run.id}.sealed`);
      const tracker = new TeamSaveTracker();
      tracker.seed(stored);
      let sealedBytes = 0;
      const write = () => {
        sealedBytes = Buffer.byteLength(JSON.stringify(stored), "utf8");
        writeSealed(file, key, `team:${stored.run.id}`, stored);
      };
      const t0 = performance.now();
      for (let i = 0; i < 20; i += 1) tracker.commit(stored, write, () => "2026-12-30T00:00:01.000Z");
      const noopSaveMs = (performance.now() - t0) / 20;

      const t1 = performance.now();
      for (let i = 0; i < 10; i += 1) {
        stored.run.events.push({ at: `2026-12-30T00:01:${String(i).padStart(2, "0")}.000Z`, text: `Mut ${i}` });
        tracker.commit(stored, write, () => `2026-12-30T00:01:${String(i).padStart(2, "0")}.000Z`);
      }
      const dirtySaveMs = (performance.now() - t1) / 10;

      const views = new TeamViews({
        records: new Map([[stored.run.id, stored]]),
        commands: new Map(),
        config: benchConfig(dir),
        saveVersion: id => tracker.version(id),
        assertRunPath: () => {},
        linear: undefined,
        usage: undefined,
        limits: { active: () => [] },
        publisher: { isPublicationPending: () => false },
        currentDate: () => new Date("2026-12-30T00:02:00.000Z"),
        visible: () => stored,
        agentEligible: () => false,
      });

      const t2 = performance.now();
      let listJsonBytes = 0;
      for (let i = 0; i < 10; i += 1) {
        const view = views.view(stored);
        const item = teamListItem(view);
        listJsonBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
      }
      const viewMs = (performance.now() - t2) / 10;
      const measure = (project: () => { title: string }, mutate: boolean) => {
        project();
        let elapsed = 0;
        for (let i = 0; i < 20; i++) {
          if (mutate) {
            stored.run.title = `Benchmark run ${i}`;
            assert.ok(tracker.commit(stored, write, () => "2026-12-30T00:02:00.000Z"));
          }
          const start = performance.now();
          const result = project();
          elapsed += performance.now() - start;
          assert.equal(result.title, stored.run.title);
        }
        return milliseconds(elapsed / 20);
      };
      results[n] = {
        noopSaveMs: Number(noopSaveMs.toFixed(2)),
        dirtySaveMs: Number(dirtySaveMs.toFixed(2)),
        sealedBytes,
        viewMs: Number(viewMs.toFixed(2)),
        listJsonBytes,
        cachedViewMs: measure(() => views.view(stored), false),
        mutatedViewMs: measure(() => views.view(stored), true),
        cachedListItemMs: measure(() => views.listItem(stored), false),
        mutatedListItemMs: measure(() => views.listItem(stored), true),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return results;
}

function benchSpriteLedger() {
  const dir = mkdtempSync(join(tmpdir(), "bench-sprite-ledger-"));
  try {
    const key = randomBytes(32);
    let now = Date.parse("2026-12-30T00:00:00.000Z");
    const ledger = new SpriteLedger(dir, key, "inf-", () => now);
    const checkpoints: Record<number, {
      beginDeleteMs: number; records: number; activeRecords: number; activeRecordsMs: number; recordsMs: number;
    }> = {};
    for (let i = 0; i < 4; i++) ledger.begin({ kind: "check", checkId: randomUUID() });
    const measure = (read: () => unknown[]) => {
      const start = performance.now();
      let count = 0;
      for (let r = 0; r < 10; r++) count = read().length;
      return { count, ms: milliseconds((performance.now() - start) / 10) };
    };
    let elapsed = 0;
    let failedAt: number | null = null;
    let errorMessage: string | null = null;
    for (let i = 1; i <= 5000; i += 1) {
      now += 1000;
      if (i % 20 === 1) elapsed = 0;
      const t0 = performance.now();
      try {
        const rec = ledger.begin({ kind: "team-member", runId: randomUUID(), memberId: randomUUID() });
        ledger.markDeleted(rec.name);
      } catch (error) {
        failedAt = i;
        errorMessage = error instanceof Error ? error.message : String(error);
        break;
      }
      elapsed += performance.now() - t0;
      if (i === 100 || i === 500 || i === 1000 || i === 2500 || i === 5000) {
        const active = measure(() => ledger.activeRecords());
        const all = measure(() => ledger.records());
        assert.equal(active.count, 4);
        assert.equal(all.count, i + active.count);
        checkpoints[i] = {
          beginDeleteMs: milliseconds(elapsed / 20), records: all.count, activeRecords: active.count,
          activeRecordsMs: active.ms, recordsMs: all.ms,
        };
      }
    }
    return { checkpoints, failedAt, errorMessage };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedComparison(store: EvidenceStore) {
  const now = () => NOW;
  store.register(evalCorpusModule(store, now));
  store.register(evalTrialsModule(store, now));
  store.register(configurationModule());
  const seed = "bench-seed";
  const ids = seedTasks({ store }, 60, false);
  const configs = [0, 1, 2, 3].map(i => ({
    ...CONFIG_A, profile: { ...CONFIG_A.profile, id: `profile-${i}`, model: `model-${i}` },
  }));
  const trialsPerTask = 2;
  const payload: TrialJobPayload = {
    projectId: PROJECT, tasks: ids, requestDigest: seed, jobDigest: seed,
    request: { kind: "compare", configurations: configs, trialsPerTask, limits: { maxTrials: 1000, maxWallMinutes: 600 } },
    pins: configs.map(config => ({ configRef: configRef(config), profileEpoch: 1, promptVersion: trialPromptVersion(config.profile) })),
  };
  seedJob({ store }, { jobId: seed, kind: "compare", tasks: ids, configs, sealedPayload: payload });
  const tasks = ids.map((key, idx) => ({
    key,
    area: `area-${idx % 6}`,
    promptOrigin: idx % 2 === 0 ? "assignment" : "commit-message",
    leftHoldout: false,
    trials: configs.flatMap((_, cfg) => Array.from({ length: trialsPerTask }, (_, slot) => ({
      configuration: cfg,
      slot,
      ending: "graded" as const,
      resolved: (idx + cfg + slot) % 3 !== 0,
      matches: true,
      tokens: 15_000,
      spentUsd: 0.12,
      cost: "complete" as const,
      minutes: 2.5,
    }))),
  } satisfies StatTask));
  store.write(tx => {
    for (const task of tasks) {
      tx.run("UPDATE eval_tasks SET area_ref=?, prompt_origin=? WHERE task_id=?", tx.index("area", task.area), task.promptOrigin, task.key);
      for (const trial of task.trials) {
        const configuration = configs[trial.configuration];
        const trialId = `${task.key}-${trial.configuration}-${trial.slot}`;
        insertTrial(tx, { trialId, jobId: seed, projectId: PROJECT, taskId: task.key, configuration, configRef: configRef(configuration),
          harness: TRIAL_HARNESS_VERSION, slot: trial.slot, attempt: 0, keepDays: 365 }, NOW);
        startTrial(tx, trialId, new Date(Date.parse(NOW) - trial.minutes * 60_000).toISOString());
        finishTrial(tx, trialId, {
          grade: { ending: trial.ending, resolved: trial.resolved, expectedPassed: Number(trial.resolved), expectedTotal: 1,
            guardPassed: true, overwritten: 0, diff: null, isolation: "isolated" },
          configId: configuration.profile.id, profileEpoch: 1, sessionId: null, patchKeepDays: 90,
        }, NOW);
        clearTrialSession(tx, trialId, { tokens: trial.tokens, usd: trial.spentUsd, complete: true });
      }
    }
  });
  return { seed, configurations: configs.length, trialsPerTask, plannedTasks: tasks.length, tasks };
}

async function benchEvalBootstrap() {
  const dir = mkdtempSync(join(tmpdir(), "bench-eval-"));
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: randomBytes(32) });
  try {
    const input = seedComparison(store);
    const areas = [...new Set(input.tasks.map(task => task.area))].map(id => ({ id, paths: [`src/${id}`] }));
    const project: Config["projects"][number] = { id: PROJECT, name: "Bench", path: dir, team: { checks: [], establishChecks: true, features: { areas } } };
    const pass = new ComparisonPass({ store, config: { projects: [project] }, now: () => NOW });
    const t0 = performance.now();
    const out = comparisonStats(input);
    const syncEventLoopBlockMs = milliseconds(performance.now() - t0);
    let workerResult: unknown;
    const listen = (worker: Worker) => worker.once("message", (result: unknown) => { workerResult = result; });
    process.once("worker", listen);
    const intervalMs = 10;
    let maxLag = 0, samples = 0;
    const start = performance.now();
    let last = start;
    const sample = () => {
      const now = performance.now();
      maxLag = Math.max(maxLag, now - last - intervalMs);
      last = now;
    };
    const timer = setInterval(() => { samples++; sample(); }, intervalMs);
    try {
      const step = await pass.stepAsync();
      sample();
      const workerPassMs = milliseconds(last - start);
      assert.equal(step, "reported");
      assert.deepEqual(workerResult, out);
      return { syncEventLoopBlockMs, pairs: out.pairs.length, areas: out.byArea.length,
        workerPassMs, workerMaxEventLoopLagMs: milliseconds(maxLag), intervalMs, samples };
    } finally {
      clearInterval(timer);
      process.off("worker", listen);
      pass.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function benchFuseBurst() {
  const dir = mkdtempSync(join(tmpdir(), "bench-fuse-"));
  const key = randomBytes(32);
  const config = benchConfig(dir);
  const ceiling = { launchesPerHour: 100, day: { tokens: 4_000_000 }, week: { tokens: 8_000_000 } };
  config.autonomy = { fuse: { host: ceiling, project: ceiling } };
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: key });
  try {
    let at = Date.parse(NOW) - 3_600_001;
    const now = () => at;
    const usage = new UsageService(config, key, new Manager(config, key), store, { now });
    await usage.tick([]);
    const reader = createFuseSpendReader(usage);
    let windowReads = 0;
    const fuse = new FuseService({ config, key, store, now, sessionExists: () => false,
      spend: input => { windowReads++; return reader(input); } });
    const prior = randomUUID();
    assert.ok(fuse.admit({ launchId: prior, projectId: "bench", purpose: "work", role: "implementer", profileId: "bench" }).ok);
    fuse.started(prior);
    at = Date.parse(NOW);
    await usage.tick([]);
    const ids = Array.from({ length: 64 }, () => randomUUID());
    windowReads = 0;
    const start = performance.now();
    for (const launchId of ids) {
      const admission = fuse.admit({ launchId, projectId: "bench", purpose: "work", role: "implementer", profileId: "bench" });
      assert.ok(admission.ok && !admission.exempt && !admission.repeat);
    }
    const burstMs = milliseconds(performance.now() - start);
    usage.close();
    return { admissions: ids.length, burstMs, windowReads, windowReadsPerAdmission: windowReads / ids.length };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function benchXtermMemory() {
  const results: Record<number, { heapDeltaMiB: number; rssDeltaMiB: number }> = {};
  for (const n of [16, 64, 128] as const) {
    const before = process.memoryUsage();
    const terms = Array.from({ length: n }, () => new headless.Terminal({ cols: 120, rows: 32, scrollback: 5000, allowProposedApi: true }));
    for (const term of terms) term.write("line ".repeat(40) + "\r\n");
    const after = process.memoryUsage();
    results[n] = {
      heapDeltaMiB: Number(((after.heapUsed - before.heapUsed) / (1024 * 1024)).toFixed(2)),
      rssDeltaMiB: Number(((after.rss - before.rss) / (1024 * 1024)).toFixed(2)),
    };
    for (const term of terms) term.dispose();
  }
  return results;
}

const report = {
  measuredAt: new Date().toISOString(),
  managerList: await benchManagerList(),
  teamSaveAndViews: benchTeamSaveAndViews(),
  spriteLedger: benchSpriteLedger(),
  evalBootstrap: await benchEvalBootstrap(),
  fuseBurst: await benchFuseBurst(),
  xtermMemory: benchXtermMemory(),
};
console.log(JSON.stringify(report, null, 2));
