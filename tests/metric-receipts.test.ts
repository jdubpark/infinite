import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { GoalService } from "../packages/host/src/goals.js";
import { ProjectSourceService } from "../packages/host/src/project-source.js";
import { pinReaderOf } from "../packages/host/src/pin-reader.js";
import { blobReader } from "../packages/host/src/git-stream.js";
import { CheckMetricScanner } from "../packages/host/src/check-metrics.js";
import { recordObservations, reviewedObservationsOf } from "../packages/host/src/check-observations.js";
import { settleCycleMetrics } from "../packages/host/src/goal-metrics.js";
import type { GoalRecordPort } from "../packages/host/src/objective-intent.js";
import type { ObjectiveState } from "../packages/host/src/objective-record.js";
import { commandDigest } from "../packages/host/src/objective-input.js";
import type { CriterionInput } from "../packages/host/src/objective-input.js";
import type { Criterion, ObjectiveRecord } from "../packages/host/src/objective-types.js";
import type { CreateGoal } from "../packages/host/src/goal-types.js";
import type { Config } from "../packages/host/src/types.js";
import type { TeamCheck, TeamCommand, TeamLineup, TeamRun } from "../packages/host/src/team-types.js";
import { TeamRegister } from "../packages/host/src/team-register.js";
import type { RegisterHolder, RegisterHost } from "../packages/host/src/team-register.js";
import { composeVerdict } from "../packages/host/src/verdict-compose.js";
import { verdictContext } from "../packages/host/src/verdict-prompt.js";

const BENCH: TeamCommand = { command: process.execPath, args: ["-e", "0"] };
const RANK = "scripts/rank.mjs";
const RUN_SCRIPT = "scripts/run.sh";
const AT = "2026-11-28T10:00:00.000Z";
const VALUE = "873.25";
const lineup: TeamLineup = {
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  implementers: [{ id: "light", label: "Light worker", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" }],
  escalations: [{ id: "strong", label: "Strong worker", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" }],
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
};
const metricInput: CriterionInput = {
  statement: "The bench stays fast", check: { kind: "metric", run: BENCH, name: "bench.ms" }, threshold: { kind: "bound", atMost: 900, unit: "ms" }, pins: [RANK, RUN_SCRIPT],
};
const createInput = (): CreateGoal => ({
  requestId: randomUUID(), projectId: "fixture", title: "Keep the bench fast", objective: "Keep the bench fast", successCriteria: "The bench stays fast",
  nonGoals: ["no paid sources"], allowedPaths: ["scripts"], evidence: ["notes.md"], maxRuns: 2, maxMinutes: 60, maxMembers: 4, parallelism: 2,
});

class Port implements GoalRecordPort {
  records = new Map<string, ObjectiveRecord>();
  read(goalId: string): ObjectiveState {
    const record = this.records.get(goalId);
    return record ? { kind: "ready", record } : { kind: "absent" };
  }
  write(goalId: string, expected: number, next: ObjectiveRecord): void {
    if (this.records.get(goalId)?.version !== expected) throw new Error("version stale");
    this.records.set(goalId, next);
  }
}

function world() {
  const f = schedulerFixture();
  const root = dirname(f.config.stateDir);
  f.config.teams = { ...f.config.teams!, lineup };
  f.config.agents = { claude: { command: process.execPath, args: [] }, codex: { command: process.execPath, args: [] } } as Config["agents"];
  const project = f.config.projects[0]!;
  project.team = { checks: [BENCH], objective: { prompts: "on", register: "on" } } as Config["projects"][number]["team"];
  project.source = { mode: "github", repository: "example/app", baseBranch: "main" };
  f.config.source = { mirrorDir: join(root, "mirrors") };
  const work = join(root, "work");
  const mirror = join(root, "mirrors", "fixture.git");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  mkdirSync(join(work, "scripts"), { recursive: true });
  git(work, "init", "--initial-branch=main");
  writeFileSync(join(work, RANK), "export const rank = 1;\n");
  writeFileSync(join(work, RUN_SCRIPT), "#!/bin/sh\nexit 0\n");
  chmodSync(join(work, RUN_SCRIPT), 0o755);
  writeFileSync(join(work, "notes.md"), "notes\n");
  git(work, "add", "-A");
  git(work, "commit", "-m", "fixture");
  mkdirSync(dirname(mirror), { recursive: true });
  git(root, "clone", "--bare", work, mirror);
  const writeStatus = (head: string) => {
    const file = join(f.config.stateDir, "projects", "fixture", "source", "status.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mode: "github", repository: "example/app", baseBranch: "main", mirrorHead: head }));
  };
  writeStatus(git(work, "rev-parse", "HEAD"));
  const advance = (path: string, text: string) => {
    writeFileSync(join(work, path), text);
    git(work, "add", "-A");
    git(work, "commit", "-m", `change ${path}`);
    git(work, "push", mirror, "main:main");
    const head = git(work, "rev-parse", "HEAD");
    writeStatus(head);
    return head;
  };
  const tip = () => git(mirror, "rev-parse", "refs/heads/main");
  const source = new ProjectSourceService(f.config, { running: async () => false });
  const teams = f.openTeam();
  const goals = new GoalService(f.config, f.key, teams);
  goals.usePinReader(pinReaderOf(source, () => undefined));
  return { f, goals, teams, mirror, advance, tip, close: () => { goals.close(); teams.close(); f.close(); } };
}

type World = ReturnType<typeof world>;

function registerOf(w: World, port: Port, events: string[]) {
  const holders = new Map<string, RegisterHolder>();
  let chain: Promise<void> = Promise.resolve();
  const host: RegisterHost = {
    holder: id => holders.get(id),
    configured: () => [BENCH],
    workspace: () => w.mirror,
    enqueue: (_runId, work) => {
      const next = chain.then(() => work());
      chain = next.catch(() => undefined);
      return next;
    },
    save: () => undefined,
    event: (_holder, text) => { events.push(text); },
    prefix: () => undefined,
    now: () => AT,
  };
  const register = new TeamRegister(host, blobReader(() => undefined));
  register.goals = port;
  return { register, holders };
}

type Row = { status: "passed" | "failed"; printed?: string };

async function reviewedPass(w: World, goalId: string, port: Port, head: string, rows: Row[]) {
  const events: string[] = [];
  const { register, holders } = registerOf(w, port, events);
  const runId = randomUUID();
  const checks: TeamCheck[] = rows.map(row => ({
    command: BENCH, status: row.status, startedAt: AT, finishedAt: AT, output: "", revision: 1, round: 1, headCommit: head,
  }));
  const run = {
    id: runId, goal: { id: goalId }, status: "ready-for-review", revision: 1, headCommit: head, baseCommit: head,
    review: { verdict: "approved", summary: "Approved.", revision: 1 }, checks, register: "on", members: [],
  } as unknown as TeamRun;
  const holder: RegisterHolder = { run, checkHead: head };
  holders.set(runId, holder);
  rows.forEach((row, index) => {
    const scanner = new CheckMetricScanner();
    if (row.printed !== undefined) scanner.push(Buffer.from(`infinite-metric bench.ms ${row.printed}\n`), "stdout");
    recordObservations(holder, checks[index]!, scanner.finish());
  });
  register.mark(holder);
  const pending = register.reviewedBounds(runId);
  register.drain();
  await register.idle();
  const bounds = register.reviewedBounds(runId);
  const record = port.records.get(goalId)!;
  const receipts = register.reviewedReceipts(runId, head);
  const pins = register.reviewedPins(runId, head);
  assert.ok(Array.isArray(receipts), "the reviewed pass is done");
  assert.ok(pins !== undefined && pins !== "pending");
  const composed = composeVerdict({ record, head, kind: "reviewed", configured: [BENCH], receipts, pins, facts: {}, changedPaths: { paths: [], truncated: false } });
  const criterion = composed.criteria.find(item => item.id === record.criteria.find(item2 => item2.check.kind === "metric")!.id)!;
  return { register, holder, run, record, receipts, composed, criterion, events, runId, pending, bounds };
}

async function started() {
  const w = world();
  const goal = await w.goals.create(createInput(), undefined, [metricInput], true);
  const port = new Port();
  const record = (w.f.readRecord<{ objectiveRecord: ObjectiveRecord }>("goal", goal.id)).objectiveRecord;
  port.records.set(goal.id, record);
  return { w, id: goal.id, port, record };
}

test("an owner's metric criterion with pins composes met inside the bound, not-met outside it, and inconclusive after a pinned file changes", { timeout: 120000 }, async () => {
  const { w, id, port, record } = await started();
  try {
    const metric = record.criteria.find(item => item.check.kind === "metric") as Criterion;
    assert.equal(metric.origin, "owner");
    assert.equal(metric.pinned?.length, 2);

    const head = w.tip();
    const inside = await reviewedPass(w, id, port, head, [{ status: "passed", printed: VALUE }]);
    const receipt = inside.receipts.find(item => item.id === metric.id)!;
    assert.deepEqual([receipt.kind, receipt.outcome], ["metric", "pass"]);
    assert.deepEqual(receipt.detail, { kind: "metric", observed: "value", name: "bench.ms", command: commandDigest(BENCH), bound: { kind: "bound", atMost: 900, unit: "ms" } });
    assert.equal(inside.criterion.state, "met");
    assert.equal(inside.pending, undefined, "a pending pass gives no bounds");
    assert.equal(inside.register.reviewedBounds(inside.runId, "f".repeat(40)), undefined, "bounds of another head are refused");
    assert.equal(inside.register.reviewedBounds(inside.runId, head)?.length, 1);
    assert.deepEqual(inside.bounds, [{ criterion: metric.id, digest: receipt.digest, command: commandDigest(BENCH), name: "bench.ms", atMost: 900, unit: "ms" }]);

    const outside = await reviewedPass(w, id, port, head, [{ status: "passed", printed: "950.5" }]);
    assert.equal(outside.criterion.state, "not-met");
    assert.equal(outside.criterion.receipt?.outcome, "fail");

    const changed = w.advance(RANK, "export const rank = 2;\n");
    const moved = await reviewedPass(w, id, port, changed, [{ status: "passed", printed: VALUE }]);
    assert.equal(moved.criterion.state, "inconclusive");
    assert.equal(moved.criterion.reason, "pinned-changed");

    const unrelated = w.advance("notes.md", "other notes\n");
    const failedFirst = await reviewedPass(w, id, port, unrelated, [{ status: "failed" }, { status: "passed", printed: VALUE }]);
    assert.equal(failedFirst.criterion.state, "inconclusive", "a command configured twice records only its first row, which failed");
    assert.equal(failedFirst.criterion.reason, "receipt-unknown");
    const none = await reviewedPass(w, id, port, unrelated, [{ status: "failed" }]);
    assert.equal(none.criterion.reason, "receipt-unknown", "a failed check can never produce not-met");
    const silent = await reviewedPass(w, id, port, unrelated, [{ status: "passed" }]);
    assert.equal(silent.criterion.reason, "receipt-unknown");
  } finally { w.close(); }
});

test("the observed number stays in metric storage and appears in no receipt, pass, event, context or verdict", { timeout: 120000 }, async () => {
  const { w, id, port } = await started();
  try {
    const head = w.tip();
    const done = await reviewedPass(w, id, port, head, [{ status: "passed", printed: VALUE }]);
    const stored = settleCycleMetrics(undefined, done.runId, reviewedObservationsOf(done.holder));
    assert.ok(JSON.stringify(stored).includes(VALUE), "the number is in metric storage");
    const context = verdictContext({ run: done.run, record: done.record, head, kind: "reviewed", receipts: done.receipts });
    assert.ok(context !== undefined);
    assert.equal(context.receipts.some(item => item.kind === "metric"), true, "the evaluator sees the receipt's outcome");
    const surfaces: [string, unknown][] = [
      ["register.pass", done.holder.register?.pass], ["receipts", done.receipts], ["events", done.events],
      ["evaluator context", context], ["verdict", done.composed],
    ];
    for (const [name, value] of surfaces) {
      const text = JSON.stringify(value);
      assert.equal(text.includes(VALUE), false, name);
    }
  } finally { w.close(); }
});
