import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import headless from "@xterm/headless";
import { comparisonStats, type StatTask } from "../packages/host/src/eval-stats.js";
import { Manager } from "../packages/host/src/manager.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { TeamSaveTracker } from "../packages/host/src/team-activity.js";
import { teamListItem } from "../packages/host/src/team-list.js";
import type { TeamMember, TeamRun, TeamTask } from "../packages/host/src/team-types.js";
import { TeamViews } from "../packages/host/src/team-views.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Config, Session } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";

const COUNTS = [4, 16, 64, 128] as const;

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
      const stateDir = join(dir, "state");
      const runDir = join(dir, "run");
      const projectPath = join(dir, "repo");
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
      const config: Config = {
        port: 0,
        origin: "http://127.0.0.1:4780",
        browserSessions: true,
        stateDir,
        runDir,
        keyFile: join(dir, "key"),
        environment: "local",
        enableDemo: false,
        maxSessions: 100,
        tokens: [],
        projects: [{ id: "bench", name: "Bench", path: projectPath }],
        agents: {},
        attention: { idleAfterMs: 20000, limitConfirmMs: 30000, hooks: { claude: true, codex: false } },
      };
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
      attempts: 1,
      revision: 1,
    });
    members.push({
      memberId,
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
    id: randomUUID(),
    projectId: "bench",
    provider: "codex",
    title: `Benchmark run (${memberCount})`,
    objective: "Measure save and view projection scaling",
    status: "working",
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
  const results: Record<number, { noopSaveMs: number; dirtySaveMs: number; sealedBytes: number; viewMs: number; listJsonBytes: number }> = {};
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
        config: {
          port: 0,
          origin: "http://127.0.0.1:4780",
          browserSessions: true,
          stateDir: dir,
          runDir: dir,
          keyFile: join(dir, "key"),
          environment: "local",
          enableDemo: false,
          maxSessions: 100,
          tokens: [],
          projects: [{ id: "bench", name: "Bench", path: dir }],
          agents: {},
          attention: { idleAfterMs: 20000, limitConfirmMs: 30000, hooks: { claude: true, codex: false } },
        },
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
      results[n] = {
        noopSaveMs: Number(noopSaveMs.toFixed(2)),
        dirtySaveMs: Number(dirtySaveMs.toFixed(2)),
        sealedBytes,
        viewMs: Number(viewMs.toFixed(2)),
        listJsonBytes,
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
    const checkpoints: Record<number, { beginDeleteMs: number; records: number }> = {};
    let failedAt: number | null = null;
    let errorMessage: string | null = null;
    for (let i = 1; i <= 5000; i += 1) {
      now += 1000;
      const t0 = performance.now();
      try {
        const rec = ledger.begin({ kind: "team-member", runId: randomUUID(), memberId: randomUUID() });
        ledger.markDeleted(rec.name);
      } catch (error) {
        failedAt = i;
        errorMessage = error instanceof Error ? error.message : String(error);
        break;
      }
      const dt = performance.now() - t0;
      if (i === 100 || i === 500 || i === 1000 || i === 2500 || i === 5000) {
        checkpoints[i] = { beginDeleteMs: Number(dt.toFixed(2)), records: ledger.records().length };
      }
    }
    return { checkpoints, failedAt, errorMessage };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function benchEvalBootstrap() {
  const tasks: StatTask[] = Array.from({ length: 60 }, (_, idx) => ({
    key: `task-${String(idx).padStart(3, "0")}`,
    area: `area-${idx % 6}`,
    promptOrigin: idx % 2 === 0 ? "assignment" : "mined",
    leftHoldout: false,
    trials: [0, 1, 2, 3].flatMap(cfg => [0, 1].map(slot => ({
      configuration: cfg,
      slot,
      ending: "done" as const,
      resolved: (idx + cfg + slot) % 3 !== 0,
      matches: true,
      tokens: 15_000,
      spentUsd: 0.12,
      cost: "complete" as const,
      minutes: 2.5,
    }))),
  }));
  const t0 = performance.now();
  const out = comparisonStats({ seed: "bench-seed", configurations: 4, trialsPerTask: 2, plannedTasks: 60, tasks });
  const ms = performance.now() - t0;
  return { syncEventLoopBlockMs: Number(ms.toFixed(2)), pairs: out.pairs.length, areas: out.byArea.length };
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
  evalBootstrap: benchEvalBootstrap(),
  xtermMemory: benchXtermMemory(),
};
console.log(JSON.stringify(report, null, 2));
