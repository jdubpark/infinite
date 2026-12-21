import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { canonicalJson } from "./evidence/crypto.js";
import { findSecret } from "./evidence/secret-scan.js";
import type { Capsule } from "./eval-types.js";
import { familyFromModel } from "./permission-families.js";
import type { RepairLoopSample } from "./repair-metrics.js";

const maxBytes = 1_048_576;
const isolation = { version: "offline-check-repair-v1", node: process.version, platform: process.platform, arch: process.arch };
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/);
const path = z.string().max(300).regex(/^[a-zA-Z0-9-][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/);
const text = z.string().refine(value => value.trim().length > 0);
const agent = z.strictObject({ program: text, family: id });
const taskSchema = z.strictObject({
  sourceTrial: id, reproduce: agent.nullable(),
  ownerWork: z.enum(["in-base", "unknown"]), decision: z.enum(["settled", "required"]),
  ownerPaths: z.array(path).max(16),
  capsule: z.strictObject({
    objective: text, steering: z.array(text), ownerAnswers: z.array(z.strictObject({ question: text, answer: text })),
    task: z.strictObject({ id, title: text, instructions: text, paths: z.array(path).min(1).max(16) }),
  }),
  failedCheck: id, requiredChecks: z.array(id).min(1).max(256), inputs: z.json(),
}).refine(t => t.requiredChecks.includes(t.failedCheck) && new Set(t.requiredChecks).size === t.requiredChecks.length);
const jobSchema = z.strictObject({
  baseCommit: z.union([z.literal("HEAD"), z.string().regex(/^[a-f0-9]{40}$/)]),
  allowanceMs: z.number().int().min(100).max(60_000),
  repair: agent, evaluate: text, review: agent, tasks: z.array(taskSchema).min(1).max(50),
}).refine(job => new Set(job.tasks.map(t => canonicalJson([t.capsule.task.id, t.sourceTrial]))).size === job.tasks.length);
const usage = z.strictObject({ tokens: z.number().int().nonnegative(), usd: z.number().nonnegative().max(1_000_000) }).nullable();
const changes = z.strictObject({ edits: z.record(z.string(), z.string()), decision: z.enum(["settled", "required"]), usage });
const judgement = z.strictObject({ verdict: z.enum(["approved", "changes-requested", "decision-required"]), usage });
type Task = z.infer<typeof taskSchema>;
type Job = z.infer<typeof jobSchema>;
type Files = Record<string, string>;
type Checks = Record<string, boolean>;
type Program = { path: string; code: string; digest: string };
type Context = { baseCommit: string; dir: string; job: Job; repair: Program; evaluate: Program; review: Program };
type Treatment = "retained" | "clean";

class Stop extends Error {}
class Gap extends Error {}
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

function checkSizeAndSecrets(value: unknown) {
  if (Buffer.byteLength(canonicalJson(value)) > maxBytes) throw new Gap("too-large");
  if (findSecret(value, { token: "", url: "" })) throw new Stop("secret-shaped");
}

function read(path: string) {
  const info = statSync(path);
  if (!info.isFile() || info.size > maxBytes) throw new Gap("unreadable");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

function program(dir: string, file: string): Program {
  const path = realpathSync(resolve(dir, file));
  const source = read(path);
  checkSizeAndSecrets(source);
  return { path, code: Buffer.from(source).toString("base64"), digest: digest(source) };
}

const invoke = `
  import { text } from "node:stream/consumers";
  const { code, request } = JSON.parse(await text(process.stdin));
  const { default: run } = await import("data:text/javascript;base64," + code);
  process.stdout.write(JSON.stringify(await run(request)));
`;

function run<T>(program: Program, request: unknown, schema: z.ZodType<T>, allowanceMs: number): T {
  checkSizeAndSecrets(request);
  const cwd = mkdtempSync(join(tmpdir(), "eval-handoff-"));
  try {
    const child = spawnSync(process.execPath, ["--permission", "--input-type=module", "--eval", invoke], {
      cwd, env: { HOME: cwd, TMPDIR: cwd }, stdio: ["pipe", "pipe", "ignore"],
      timeout: allowanceMs, killSignal: "SIGKILL", maxBuffer: maxBytes, encoding: "utf8",
      input: JSON.stringify({ code: program.code, request }),
    });
    if (child.error && "code" in child.error && child.error.code === "ETIMEDOUT") throw new Gap("timeout");
    if (child.error || child.status !== 0) throw new Gap("execution-error");
    return schema.parse(JSON.parse(child.stdout));
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

function git(...args: string[]) {
  const data = execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...args], {
    stdio: ["ignore", "pipe", "ignore"], maxBuffer: maxBytes, timeout: 10_000,
    env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1" },
  });
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
}

function baseFiles(task: Task, base: string): Files {
  const paths = [...task.capsule.task.paths, ...task.ownerPaths];
  if (new Set(paths).size !== paths.length) throw new Stop("overlapping-scope");
  const files: Files = Object.create(null);
  for (const line of git("ls-tree", "-z", base, "--", ...paths).split("\0").filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(line);
    if (!match || !paths.includes(match[2])) throw new Gap("unsupported-base");
    files[match[2]] = git("cat-file", "blob", match[1]);
  }
  if (Object.keys(files).length !== paths.length) throw new Gap("missing-base");
  checkSizeAndSecrets(files);
  return files;
}

function edit(capsule: Capsule, files: Files, result: z.infer<typeof changes>) {
  if (result.decision !== "settled") throw new Stop("decision-required");
  for (const key of Object.keys(result.edits)) {
    if (!capsule.task.paths.includes(key)) throw new Stop("protected-edit");
  }
  const next = { ...files, ...result.edits };
  checkSizeAndSecrets(next);
  return next;
}

function evaluate(ctx: Context, task: Task, files: Files): Checks {
  const checks = run(ctx.evaluate, { files, inputs: task.inputs }, z.record(id, z.boolean()), ctx.job.allowanceMs);
  if (Object.keys(checks).length !== task.requiredChecks.length || !task.requiredChecks.every(key => Object.hasOwn(checks, key))) {
    throw new Gap("incomplete-checks");
  }
  return checks;
}

function freeze(ctx: Context, task: Task) {
  if (task.ownerWork !== "in-base") throw new Stop("owner-work-unknown");
  if (task.decision !== "settled") throw new Stop("decision-required");
  if (!task.reproduce) throw new Gap("missing-checkpoint");
  const base = baseFiles(task, ctx.baseCommit);
  const reproduce = program(ctx.dir, task.reproduce.program);
  const candidates = Object.keys(base).map(file => resolve(file));
  if ([ctx.evaluate, ctx.repair, ctx.review, reproduce].some(p => candidates.includes(p.path))) throw new Stop("program-in-scope");
  const family = (value: string) => familyFromModel(value) ?? (/^offline-[a-z0-9]+$/.test(value) ? value : undefined);
  const authors = [family(task.reproduce.family), family(ctx.job.repair.family)];
  const reviewer = family(ctx.job.review.family);
  if (!reviewer || authors.includes(undefined) || authors.includes(reviewer)
    || [ctx.evaluate, ctx.repair, reproduce].some(p => p.digest === ctx.review.digest)) throw new Gap("review-not-independent");
  const { capsule } = task;
  const before = evaluate(ctx, task, base);
  const failed = edit(capsule, base, run(reproduce, { capsule, files: base }, changes, ctx.job.allowanceMs));
  if (digest(failed) === digest(base)) throw new Gap("no-partial-work");
  const after = evaluate(ctx, task, failed);
  if (after[task.failedCheck]) throw new Gap("failure-not-reproduced");
  const checkpoint = {
    taskId: capsule.task.id, sourceTrial: task.sourceTrial, cause: "check",
    baseCommit: ctx.baseCommit, parent: digest(base), tree: digest(failed), source: reproduce.digest,
    authors, reviewer, repair: ctx.repair.digest, review: ctx.review.digest, evaluator: ctx.evaluate.digest,
    inputs: digest(task.inputs), context: digest({ capsule, ownerPaths: task.ownerPaths, requiredChecks: task.requiredChecks, failedCheck: task.failedCheck }),
    allowanceMs: ctx.job.allowanceMs, isolation,
  };
  return { checkpoint, pairId: digest(checkpoint), base, failed, before, after };
}

type Pair = ReturnType<typeof freeze>;
type Metrics = Pick<RepairLoopSample, "attempts" | "durationMs" | "outcome" | "measured" | "usd" | "tokens">;

function trial(ctx: Context, task: Task, pair: Pair, treatment: Treatment) {
  const started = performance.now();
  const files = treatment === "retained" ? pair.failed : pair.base;
  const { capsule } = task;
  const metrics: Metrics = { attempts: 1, measured: false, outcome: "unresolved" };
  const usage: z.infer<typeof changes>["usage"][] = [];
  let stopped = false;
  let stage: "repair" | "check" | "review" = "repair";
  let reason = "execution-error", checksPassed: boolean | null = null, review: string | null = null;
  let regressions: number | null = null, validWorkLost: number | null = null, resultTree: string | null = null;
  try {
    metrics.attempts++;
    const repair = run(ctx.repair, { capsule, files }, changes, ctx.job.allowanceMs);
    usage.push(repair.usage);
    const candidate = edit(capsule, files, repair);
    resultTree = digest(candidate);
    stage = "check";
    metrics.attempts++;
    const checks = evaluate(ctx, task, candidate);
    const lost = task.requiredChecks.filter(key => !checks[key]);
    regressions = lost.filter(key => pair.before[key]).length;
    validWorkLost = lost.filter(key => pair.after[key] && !pair.before[key]).length;
    checksPassed = lost.length === 0;
    reason = "check-failed";
    if (checksPassed) {
      stage = "review";
      metrics.attempts++;
      const result = run(ctx.review, { capsule, files: candidate, base: pair.base }, judgement, ctx.job.allowanceMs);
      usage.push(result.usage);
      review = result.verdict;
      if (review === "decision-required") throw new Stop("decision-required");
      reason = review;
      if (review === "approved") metrics.outcome = "resolved";
    }
    if (usage.every(u => u !== null)) {
      metrics.measured = true;
      metrics.tokens = usage.reduce((sum, u) => sum + u.tokens, 0);
      metrics.usd = usage.reduce((sum, u) => sum + Math.round(u.usd * 1e6), 0) / 1e6;
    }
  } catch (error) {
    stopped = error instanceof Stop;
    reason = error instanceof Gap || error instanceof Stop ? error.message : "execution-error";
  }
  const incomplete = checksPassed === null || (checksPassed && review !== "approved" && review !== "changes-requested");
  metrics.durationMs = Math.round(performance.now() - started);
  return {
    trialId: digest({ pairId: pair.pairId, treatment }), treatment, startTree: digest(files), resultTree,
    stage, checksPassed, review, reason, incomplete, regressions, validWorkLost, stopped, ...metrics,
  };
}

function compare(ctx: Context, task: Task) {
  const start = performance.now();
  const pair = freeze(ctx, task);
  const retained = trial(ctx, task, pair, "retained");
  const clean = retained.stopped ? null : trial(ctx, task, pair, "clean");
  const common = { pairId: pair.pairId, checkpoint: pair.checkpoint, retained, pairElapsedMs: Math.round(performance.now() - start) };
  if (!clean || clean.stopped) return { ...common, stopped: true as const, clean };
  return { ...common, stopped: false as const, clean };
}

function loadContext(job: Job, dir: string): Context {
  checkSizeAndSecrets(job);
  const baseCommit = git("rev-parse", "--verify", job.baseCommit + "^{commit}").trim();
  return {
    job, dir, baseCommit, repair: program(dir, job.repair.program),
    evaluate: program(dir, job.evaluate), review: program(dir, job.review.program),
  };
}

export function replayOfflineHandoffs(filename: string) {
  const job = jobSchema.parse(JSON.parse(read(filename)));
  let ctx: Context | undefined;
  let stopReason: string | undefined;
  try {
    ctx = loadContext(job, dirname(resolve(filename)));
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stopReason = error.message;
  }
  const pairs: Extract<ReturnType<typeof compare>, { stopped: false }>[] = [];
  const gaps = [];
  let stopped = !ctx;
  for (const task of job.tasks) {
    if (!ctx) break;
    try {
      const result = compare(ctx, task);
      if (result.stopped) {
        gaps.push({ taskId: task.capsule.task.id, sourceTrial: task.sourceTrial, reason: result.clean?.reason ?? result.retained.reason, result });
        stopped = true;
        break;
      }
      pairs.push(result);
    } catch (error) {
      const reason = error instanceof Gap || error instanceof Stop ? error.message : "irreproducible";
      gaps.push({ taskId: task.capsule.task.id, sourceTrial: task.sourceTrial, reason });
      if (error instanceof Stop) {
        stopped = true;
        break;
      }
    }
  }
  const paired = { retainedOnly: 0, cleanOnly: 0, bothResolved: 0, neitherResolved: 0, incomplete: 0 };
  for (const { retained, clean } of pairs) {
    if (retained.incomplete || clean.incomplete) paired.incomplete++;
    else if (retained.outcome === "resolved" && clean.outcome === "resolved") paired.bothResolved++;
    else if (retained.outcome === "resolved") paired.retainedOnly++;
    else if (clean.outcome === "resolved") paired.cleanOnly++;
    else paired.neitherResolved++;
  }
  const summarize = (arm: Treatment) => {
    const trials = pairs.map(pair => pair[arm]);
    return {
      trials: trials.length, resolved: trials.filter(t => t.outcome === "resolved").length,
      incomplete: trials.filter(t => t.incomplete).length,
      timedOut: trials.filter(t => t.reason === "timeout").length, priced: trials.filter(t => t.measured).length,
    };
  };
  return {
    reviewSource: "trusted-offline-program", programTimeoutMs: job.allowanceMs,
    ...(stopReason ? { reason: stopReason } : {}),
    requested: job.tasks.length, matched: pairs.length, notRun: job.tasks.length - pairs.length - gaps.length, stopped,
    retained: summarize("retained"), clean: summarize("clean"), paired, gaps, pairs,
  };
}
