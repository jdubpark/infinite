import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { GoalService } from "../packages/host/src/goals.js";
import { ProjectSourceService } from "../packages/host/src/project-source.js";
import { pinReaderOf } from "../packages/host/src/pin-reader.js";
import type { PinReader } from "../packages/host/src/pin-reader.js";
import { blobReader } from "../packages/host/src/git-stream.js";
import { pinPlans, pinResultOf } from "../packages/host/src/pin-result.js";
import type { PinOutcome } from "../packages/host/src/pin-result.js";
import { composeVerdict } from "../packages/host/src/verdict-compose.js";
import { definitionDigest } from "../packages/host/src/objective-receipts.js";
import type { ObjectiveReceipt } from "../packages/host/src/objective-receipts.js";
import type { CorrectionOp, CriterionInput } from "../packages/host/src/objective-input.js";
import { objectiveRecordLines } from "../packages/host/src/objective-cli.js";
import { readStoredRecord } from "../packages/host/src/objective-record.js";
import { PINS_RESOLVED_OP, objectiveRecordSchema } from "../packages/host/src/objective-types.js";
import type { Criterion, ObjectiveRecord } from "../packages/host/src/objective-types.js";
import type { CreateGoal } from "../packages/host/src/goal-types.js";
import type { Config } from "../packages/host/src/types.js";
import type { TeamCommand, TeamLineup } from "../packages/host/src/team-types.js";

const BENCH: TeamCommand = { command: process.execPath, args: ["-e", "0"] };
const RANK = "scripts/rank.mjs";
const RUN = "scripts/run.sh";
const lineup: TeamLineup = {
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  implementers: [{ id: "light", label: "Light worker", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" }],
  escalations: [{ id: "strong", label: "Strong worker", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" }],
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
};
const LONG = Array.from({ length: 8 }, (_, index) => `deep/${"n".repeat(100)}/${"m".repeat(100)}/file${index}.txt`);
const promote: CorrectionOp = { op: "schema.promote", to: 2 };
const metricInput = (pins: string[] = [RANK, RUN]): CriterionInput => ({
  statement: "The bench stays fast", check: { kind: "metric", run: BENCH, name: "bench.ms" }, threshold: { kind: "bound", atMost: 900, unit: "ms" }, pins,
});
const addMetric = (pins?: string[]): CorrectionOp => ({ op: "criterion.add", criterion: metricInput(pins) });
const createInput = (): CreateGoal => ({
  requestId: randomUUID(), projectId: "fixture", title: "Keep the bench fast", objective: "Keep the bench fast", successCriteria: "The bench stays fast",
  nonGoals: ["no paid sources"], allowedPaths: ["scripts"], evidence: ["notes.md"], maxRuns: 2, maxMinutes: 60, maxMembers: 4, parallelism: 2,
});

type Options = { register?: "on" | "off"; source?: "github" | "laptop" | "none"; mirrorHead?: boolean; unreachable?: boolean };

function world(options: Options = {}) {
  const f = schedulerFixture();
  const root = dirname(f.config.stateDir);
  f.config.teams = { ...f.config.teams!, lineup };
  f.config.agents = { claude: { command: process.execPath, args: [] }, codex: { command: process.execPath, args: [] } } as Config["agents"];
  const project = f.config.projects[0]!;
  project.team = { checks: [BENCH], objective: { prompts: "on", register: options.register ?? "on" } } as Config["projects"][number]["team"];
  const kind = options.source ?? "github";
  if (kind === "github") project.source = { mode: "github", repository: "example/app", baseBranch: "main" };
  if (kind === "laptop") project.source = { mode: "laptop" };
  f.config.source = { mirrorDir: join(root, "mirrors") };
  const work = join(root, "work");
  const mirror = join(root, "mirrors", "fixture.git");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  mkdirSync(join(work, "scripts"), { recursive: true });
  git(work, "init", "--initial-branch=main");
  writeFileSync(join(work, RANK), "export const rank = 1;\n");
  writeFileSync(join(work, RUN), "#!/bin/sh\nexit 0\n");
  chmodSync(join(work, RUN), 0o755);
  symlinkSync("rank.mjs", join(work, "scripts/link.mjs"));
  writeFileSync(join(work, "notes.md"), "notes\n");
  for (const path of LONG) { mkdirSync(dirname(join(work, path)), { recursive: true }); writeFileSync(join(work, path), "x\n"); }
  git(work, "add", "-A");
  git(work, "commit", "-m", "fixture");
  mkdirSync(dirname(mirror), { recursive: true });
  git(root, "clone", "--bare", work, mirror);
  const writeStatus = (head: string | undefined) => {
    const file = join(f.config.stateDir, "projects", "fixture", "source", "status.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mode: "github", repository: "example/app", baseBranch: "main", ...(head === undefined ? {} : { mirrorHead: head }) }));
  };
  writeStatus(options.mirrorHead === false ? undefined : git(work, "rev-parse", "HEAD"));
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
  const tree = (commit: string, ...paths: string[]) => git(mirror, "ls-tree", commit, "--", ...paths).split("\n").map(line => {
    const [header, path] = line.split("\t") as [string, string];
    const [mode, , blob] = header.split(" ") as [string, string, string];
    return { path, blob, mode };
  });
  const source = new ProjectSourceService(f.config, { running: async () => false });
  const real = pinReaderOf(source, () => undefined);
  const calls = { count: 0 };
  const reader: PinReader = (...args) => { calls.count++; return real(...args); };
  const teams = f.openTeam();
  const goals = new GoalService(f.config, f.key, teams);
  goals.usePinReader(reader);
  if (options.unreachable === true) renameSync(mirror, `${mirror}.moved`);
  const close = () => { goals.close(); teams.close(); f.close(); };
  return { f, goals, calls, git, work, mirror, advance, tip, tree, close, project };
}

type World = ReturnType<typeof world>;

async function started(w: World) {
  const goal = await w.goals.create(createInput());
  return goal.id;
}

const correct = (w: World, id: string, ops: CorrectionOp[], requestId = randomUUID()) =>
  w.goals.correctObjective(id, { requestId, version: w.goals.objectiveRecord(id).version, ops });

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as { code?: string }).code ?? "no-code";
  }
  return "no-throw";
}

const storedRecord = (w: World, id: string) => (w.f.readRecord<{ objectiveRecord: ObjectiveRecord }>("goal", id)).objectiveRecord;

test("an owner pin resolves at the mirror's base tip, names the commit and rebuilds to the earlier digest", { timeout: 120000 }, async () => {
  const w = world();
  try {
    const id = await started(w);
    const before = w.goals.objectiveRecord(id);
    const first = await correct(w, id, [promote, addMetric()]);
    const tip = w.tip();
    const criterion = first.record.criteria.find(item => item.id === "c1")!;
    assert.deepEqual(criterion.pinned, w.tree(tip, RANK, RUN), "blob and mode equal git ls-tree at the tip");
    assert.equal(criterion.pinned![1]!.mode, "100755");
    const resolved = first.log.filter(entry => entry.op === PINS_RESOLVED_OP);
    assert.equal(resolved.length, 1, "one pins.resolved entry per pin op");
    assert.equal(resolved[0]!.version, first.version, "in the version of the add");
    assert.equal(resolved[0]!.target, "c1");
    assert.deepEqual(resolved[0]!.after, { inline: { commit: tip, paths: [RANK, RUN] } });
    assert.deepEqual(first.log.filter(entry => entry.version === first.version).map(entry => entry.op), ["schema.promoted", "criterion.added", PINS_RESOLVED_OP]);
    const lines = objectiveRecordLines(first, id);
    assert.ok(lines.some(line => line.includes(`pinned at ${tip.slice(0, 12)}`) && line.includes(RANK)), lines.join("\n"));
    assert.equal(w.calls.count, 1);

    const moved = w.advance(RANK, "export const rank = 2;\n");
    assert.notEqual(moved, tip);
    const kept = await correct(w, id, [{ op: "criterion.edit", id: "c1", statement: "The bench stays quick" }]);
    assert.deepEqual(kept.record.criteria.find(item => item.id === "c1")!.pinned, criterion.pinned, "an edit that omits pins keeps them");
    assert.equal(kept.log.filter(entry => entry.op === PINS_RESOLVED_OP).length, 1);
    assert.equal(w.calls.count, 1, "an edit with no pins does no git I/O");

    const repinned = await correct(w, id, [{ op: "criterion.edit", id: "c1", pins: [RANK] }]);
    assert.deepEqual(repinned.record.criteria.find(item => item.id === "c1")!.pinned, w.tree(moved, RANK), "new pins resolve at the new tip");
    const entries = repinned.log.filter(entry => entry.op === PINS_RESOLVED_OP);
    assert.equal(entries.length, 2, "a new pin op writes a new entry");
    assert.deepEqual(entries[1]!.after, { inline: { commit: moved, paths: [RANK] } });

    assert.equal(w.goals.objectiveRecord(id, before.version).record.digest, before.record.digest, "rebuild across the promotion and pins gives the earlier digest");
    assert.equal(w.goals.objectiveRecord(id, first.version).record.digest, first.record.digest);
    assert.equal(w.goals.objectiveRecord(id, kept.version).record.digest, kept.record.digest);
  } finally { w.close(); }
});

test("a pinned criterion without a pins.resolved entry for its paths is not a valid record", { timeout: 120000 }, async () => {
  const w = world();
  try {
    const id = await started(w);
    await correct(w, id, [promote, addMetric()]);
    const record = storedRecord(w, id);
    assert.ok(objectiveRecordSchema.safeParse(record).success, "the stored record is valid");
    const without = { ...record, log: record.log.filter(entry => entry.op !== PINS_RESOLVED_OP) };
    assert.equal(objectiveRecordSchema.safeParse(without).success, false);
    assert.deepEqual(readStoredRecord(JSON.parse(JSON.stringify(without)), record.owner), { kind: "unavailable", reason: "record-invalid" });
    const wrong = { ...record, log: record.log.map(entry => (entry.op === PINS_RESOLVED_OP ? { ...entry, after: { inline: { commit: "a".repeat(40), paths: [RUN, RANK] } } } : entry)) };
    assert.equal(objectiveRecordSchema.safeParse(wrong).success, false, "the entry names the criterion's paths in order");
  } finally { w.close(); }
});

test("an owner pin that cannot be taken refuses the whole correction and changes nothing", { timeout: 120000 }, async () => {
  const w = world();
  try {
    const id = await started(w);
    const version = w.goals.objectiveRecord(id).version;
    const refuse = (ops: CorrectionOp[]) => codeOf(() => correct(w, id, ops));
    assert.equal(await refuse([promote, addMetric(["scripts/link.mjs"])]), "objective-pin-unresolved", "a symlink");
    assert.equal(await refuse([promote, addMetric(["scripts"])]), "objective-pin-unresolved", "a directory");
    assert.equal(await refuse([promote, addMetric(["scripts/missing.mjs"])]), "objective-pin-unresolved", "a missing path");
    assert.equal(await refuse([promote, addMetric([RANK, RANK])]), "objective-op-invalid", "duplicate paths");
    assert.equal(await refuse([promote, addMetric(Array.from({ length: 9 }, (_, index) => `scripts/p${index}.mjs`))]), "objective-op-invalid", "nine pins");
    assert.equal(await refuse([promote, addMetric(LONG)]), "objective-criterion-too-large", "paths too long for one criterion");
    assert.equal(await refuse([promote, { op: "criterion.add", criterion: { ...metricInput(), pins: undefined } } as CorrectionOp]), "objective-op-invalid", "a metric criterion with no pins");
    assert.equal(await refuse([addMetric()]), "objective-promotion-required", "a metric criterion without the promotion");
    assert.equal(w.goals.objectiveRecord(id).version, version, "nothing was written");
    assert.equal(w.calls.count, 5, "the five requests that passed the schema and the gate read the mirror once each; the other three did not");
  } finally { w.close(); }
});

test("pins are unavailable without a GitHub mirror that has fetched", { timeout: 120000 }, async () => {
  for (const options of [{ source: "laptop" }, { source: "none" }, { mirrorHead: false }, { unreachable: true }] as Options[]) {
    const w = world(options);
    try {
      const id = await started(w);
      assert.equal(await codeOf(() => correct(w, id, [promote, addMetric()])), "objective-pins-unavailable", JSON.stringify(options));
      assert.equal(w.goals.objectiveRecord(id).version, 1);
    } finally { w.close(); }
  }
});

test("the register gate refuses a metric criterion and pins on any criterion, with no git I/O", { timeout: 120000 }, async () => {
  const w = world({ register: "off" });
  try {
    const id = await started(w);
    assert.equal(await codeOf(() => correct(w, id, [promote, addMetric()])), "objective-register-off");
    const plain: CorrectionOp = { op: "criterion.add", criterion: { statement: "Pinned plain", check: { kind: "command", run: BENCH }, threshold: { kind: "pass" }, pins: [RANK] } };
    assert.equal(await codeOf(() => correct(w, id, [plain])), "objective-register-off");
    const judged: CorrectionOp = { op: "criterion.add", criterion: { statement: "Say why", check: { kind: "judgement", item: "method-applied" }, threshold: { kind: "pass" } } };
    assert.equal(await codeOf(() => correct(w, id, [judged])), "no-throw", "a criterion with neither is not gated by the register");
    assert.equal(w.calls.count, 0, "a refused request does no git I/O");
    const requestId = randomUUID();
    const create = { ...createInput(), requestId };
    assert.equal(await codeOf(async () => w.goals.create(create, undefined, [metricInput()], true)), "objective-register-off");
    assert.equal(w.calls.count, 0);
  } finally { w.close(); }
});

test("a replay returns the first view and never touches git, even with the mirror gone", { timeout: 120000 }, async () => {
  const w = world();
  try {
    const id = await started(w);
    const requestId = randomUUID();
    const first = await w.goals.correctObjective(id, { requestId, version: 1, ops: [promote, addMetric()] });
    assert.equal(w.calls.count, 1);
    renameSync(w.mirror, `${w.mirror}.moved`);
    const replay = await w.goals.correctObjective(id, { requestId, version: 1, ops: [promote, addMetric()] });
    assert.deepEqual(replay, first);
    assert.equal(w.calls.count, 1, "the replay did not resolve again");
    assert.equal(await codeOf(() => correct(w, id, [{ op: "criterion.edit", id: "c1", pins: [RANK] }])), "objective-pins-unavailable", "a new request with the mirror gone is refused");
    assert.equal(w.goals.objectiveRecord(id).version, first.version);
  } finally { w.close(); }
});

test("a goal created with a metric criterion promotes only when the body says so, and pins before the goal exists", { timeout: 120000 }, async () => {
  const w = world();
  try {
    const refused = { ...createInput(), requestId: randomUUID() };
    assert.equal(await codeOf(async () => w.goals.create(refused, undefined, [metricInput()])), "objective-promotion-required");
    assert.equal(w.calls.count, 0, "refused before any git read");
    assert.equal(await codeOf(async () => w.goals.create({ ...createInput(), requestId: randomUUID() }, undefined, [metricInput(["scripts/link.mjs"])], true)), "objective-pin-unresolved");
    const plainPromote = { ...createInput(), requestId: randomUUID() };
    const judged: CriterionInput = { statement: "Say why", check: { kind: "judgement", item: "method-applied" }, threshold: { kind: "pass" } };
    assert.equal(await codeOf(async () => w.goals.create(plainPromote, undefined, [judged], true)), "objective-promotion-unneeded");

    const calls = w.calls.count;
    const body = { ...createInput(), requestId: randomUUID() };
    const goal = await w.goals.create(body, undefined, [metricInput()], true);
    assert.equal(w.calls.count, calls + 1);
    const view = w.goals.objectiveRecord(goal.id);
    assert.equal(view.record.schemaVersion, 2);
    const criterion = view.record.criteria.find(item => item.check.kind === "metric")!;
    assert.deepEqual(criterion.pinned, w.tree(w.tip(), RANK, RUN));
    assert.equal(view.log.filter(entry => entry.op === PINS_RESOLVED_OP).length, 1);
    renameSync(w.mirror, `${w.mirror}.moved`);
    const again = await w.goals.create(body, undefined, [metricInput()], true);
    assert.equal(again.id, goal.id, "a replayed creation returns the goal");
    assert.equal(w.calls.count, calls + 1, "and does no git I/O");
  } finally { w.close(); }
});

test("an owner pin on a command criterion composes met only while the pinned files hold at the reviewed head", { timeout: 120000 }, async () => {
  const w = world();
  try {
    const id = await started(w);
    const command: CorrectionOp = { op: "criterion.add", criterion: { statement: "The ranking verifies", check: { kind: "command", run: BENCH }, threshold: { kind: "pass" }, pins: [RANK] } };
    const view = await correct(w, id, [promote, addMetric(), command]);
    const record = storedRecord(w, id);
    const subject = record.criteria.find(item => item.id === "c2")! as Criterion;
    assert.deepEqual(subject.pinned, w.tree(w.tip(), RANK));
    assert.equal(view.record.criteria.find(item => item.id === "c2")!.check.kind, "command");

    const reader = blobReader(() => undefined);
    const signal = new AbortController().signal;
    const composeAt = async (head: string) => {
      const plans = pinPlans(record.criteria);
      const outcomes = new Map<string, PinOutcome>();
      for (const plan of plans) for (const pin of plan.pinned) outcomes.set(pin.path, await reader.pin(w.mirror, head, pin.path, signal));
      const pins = pinResultOf(head, plans, outcomes, new Map(plans.map(plan => [plan.id, plan.pinDigest])));
      const receipt: ObjectiveReceipt = {
        digest: definitionDigest(subject), handle: `receipt:${id}:1:c2`, kind: "command", subject: "criterion", id: "c2", commit: head, outcome: "pass",
        at: "2026-11-28T10:00:00.000Z", detail: { kind: "command", observed: "passed", round: 1 },
      };
      const composed = composeVerdict({ record, head, kind: "reviewed", configured: [BENCH], receipts: [receipt], pins, facts: {}, changedPaths: { paths: [], truncated: false } });
      return composed.criteria.find(item => item.id === "c2")!;
    };
    const unchanged = w.advance("notes.md", "other notes\n");
    const held = await composeAt(unchanged);
    assert.equal(held.state, "met", "the pinned file is as the owner pinned it");
    const changed = w.advance(RANK, "export const rank = 3;\n");
    const moved = await composeAt(changed);
    assert.equal(moved.state, "inconclusive");
    assert.equal(moved.reason, "pinned-changed");
  } finally { w.close(); }
});

test("pins on a command criterion need a promotion, and a promotion needs a metric criterion or pins", { timeout: 120000 }, async () => {
  const w = world();
  try {
    const id = await started(w);
    const pinned = (): CorrectionOp => ({ op: "criterion.add", criterion: { statement: "The ranking verifies", check: { kind: "command", run: BENCH }, threshold: { kind: "pass" }, pins: [RANK] } });
    assert.equal(await codeOf(() => correct(w, id, [pinned()])), "objective-promotion-required");
    assert.equal(await codeOf(() => correct(w, id, [promote])), "objective-promotion-unneeded");
    assert.equal(w.goals.objectiveRecord(id).version, 1);
    const view = await correct(w, id, [promote, pinned()]);
    assert.equal(view.record.schemaVersion, 2);
    assert.equal(view.log.filter(entry => entry.op === "schema.promoted").length, 1);
    assert.deepEqual(view.record.criteria.find(item => item.id === "c1")!.pinned, w.tree(w.tip(), RANK));

    const body = (): CriterionInput => ({ statement: "The ranking verifies", check: { kind: "command", run: BENCH }, threshold: { kind: "pass" }, pins: [RANK] });
    assert.equal(await codeOf(async () => w.goals.create({ ...createInput(), requestId: randomUUID() }, undefined, [body()])), "objective-promotion-required");
    const goal = await w.goals.create({ ...createInput(), requestId: randomUUID() }, undefined, [body()], true);
    assert.equal(w.goals.objectiveRecord(goal.id).record.schemaVersion, 2);
  } finally { w.close(); }
});
