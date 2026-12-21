import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "handoff-job-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "tests/fixtures/eval-handoff");
  cpSync(resolve("tests/fixtures/eval-handoff"), dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  git("add", "tests");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Base");
  const head = git("rev-parse", "HEAD");
  const put = (name: string, body: string) => writeFileSync(join(dir, name), body);
  const jobFile = join(dir, "job.json");
  const job = JSON.parse(readFileSync(jobFile, "utf8"));
  const replay = (status = 0) => {
    put("job.json", JSON.stringify(job));
    const before = git("diff", "HEAD");
    const command = ["--import", import.meta.resolve("tsx"), resolve("scripts/eval-handoff.ts"), jobFile];
    const run = spawnSync(process.execPath, command, { cwd, timeout: 30_000, encoding: "utf8",
      env: { ...process.env, HANDOFF_PRIVATE_MARKER: "must stay private" } });
    assert.equal(run.status, status, run.stderr || String(run.error));
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("diff", "HEAD"), before);
    return JSON.parse(run.stdout);
  };
  return { job, replay, put, head };
}

test("the offline CLI pairs repairs of the same checkpoint and distinguishes helpful from harmful edits", t => {
  const { job, replay, put, head } = fixture(t);
  put("routes.json", "owner edits outside the base");
  const [task] = job.tasks;
  job.tasks.push({ ...task, sourceTrial: "absent", reproduce: null },
    { ...task, sourceTrial: "irreproducible", failedCheck: "home" });
  const report = replay();
  assert.equal(report.requested, 4);
  assert.equal(report.matched, 2);
  assert.deepEqual([report.retained.resolved, report.clean.resolved], [1, 1]);
  assert.deepEqual(report.paired, { retainedOnly: 1, cleanOnly: 1, bothResolved: 0, neitherResolved: 0, incomplete: 0 });
  const stale = report.pairs[1];
  assert.equal(stale.retained.reason, "check-failed");
  assert.equal(stale.clean.review, "approved");
  assert.equal(stale.clean.outcome, "resolved");
  assert.deepEqual(report.gaps.map((g: { reason: string }) => g.reason), ["missing-checkpoint", "failure-not-reproduced"]);
  const [{ checkpoint, retained, clean }] = report.pairs;
  assert.equal(checkpoint.baseCommit, head);
  assert.equal(checkpoint.tree, retained.startTree);
  assert.equal(checkpoint.parent, clean.startTree);
  assert.notEqual(retained.startTree, clean.startTree);
  assert.notEqual(retained.trialId, clean.trialId);
  assert.deepEqual([retained.checksPassed, retained.review, retained.outcome], [true, "approved", "resolved"]);
  assert.deepEqual([clean.checksPassed, clean.review, clean.outcome], [false, null, "unresolved"]);
  assert.equal(clean.resultTree, retained.startTree);
  assert.deepEqual([clean.stage, clean.reason, report.clean.incomplete, report.notRun], ["check", "check-failed", 0, 0]);
  assert.equal(report.retained.priced, 0);
  assert.equal(retained.usd, undefined);
  assert.ok(retained.durationMs > 0);
  assert.deepEqual([retained.attempts, clean.attempts], [4, 3]);
  t.diagnostic(JSON.stringify({ retained: report.retained, clean: report.clean, gaps: report.gaps }));
  job.tasks.length = 1;
  put("unavailable.mjs", "export default () => { throw Error(); }");
  const review = job.review.program;
  job.review.program = "unavailable.mjs";
  const unavailable = replay();
  const reviewFailure = unavailable.pairs[0].retained;
  assert.deepEqual([reviewFailure.stage, reviewFailure.reason, reviewFailure.checksPassed, reviewFailure.review],
    ["review", "execution-error", true, null]);
  assert.equal(unavailable.retained.incomplete, 1);
  assert.equal(unavailable.paired.incomplete, 1);
  job.review.program = review;
  task.inputs.help = "/new/help";
  const [changed] = replay().pairs;
  assert.equal(changed.checkpoint.tree, checkpoint.tree);
  assert.notEqual(changed.retained.trialId, retained.trialId);
  assert.equal(changed.retained.outcome, "unresolved");
});

test("only verified, independently reviewed results recover and every launched pair counts even on timeout", t => {
  const { job, replay, put } = fixture(t);
  job.tasks.length = 1;
  job.allowanceMs = 1500;
  put("repair.mjs", `
    export default function repair(request) {
      const { files, capsule } = request;
      if (process.env.HANDOFF_PRIVATE_MARKER || Object.keys(request).sort().join() !== "capsule,files"
          || capsule.ownerAnswers[0].answer !== "No." || process.permission.has("fs.read")
          || process.permission.has("child") || process.permission.has("fs.write")) throw Error();
      const [path] = capsule.task.paths;
      const routes = JSON.parse(files[path]);
      if (!routes.home) while (true) {}
      routes.help = "/docs/help";
      routes.unrequested = "/extra";
      return { edits: { [path]: JSON.stringify(routes) }, decision: "settled", usage: { tokens: 14, usd: 0.02 } };
    }`);
  const result = replay();
  assert.deepEqual(result.paired, { retainedOnly: 0, cleanOnly: 0, bothResolved: 0, neitherResolved: 0, incomplete: 1 });
  assert.deepEqual(result.clean, { trials: 1, resolved: 0, timedOut: 1, priced: 0, incomplete: 1 });
  assert.equal(result.pairs[0].clean.stage, "repair");
  const [{ retained }] = result.pairs;
  assert.equal(retained.checksPassed, true);
  assert.equal(retained.review, "changes-requested");
  assert.deepEqual([retained.stage, result.retained.incomplete], ["review", 0]);
  assert.equal(result.retained.resolved, 0);
  assert.equal(result.retained.priced, 0);
  put("repair.mjs", `export default ({ capsule }) => ({
    edits: { [capsule.task.paths[0]]: "{}" }, decision: "settled", usage: { tokens: 5, usd: 0.01 }
  });`);
  const negative = replay();
  assert.equal(negative.paired.neitherResolved, 1);
  const [regression] = negative.pairs;
  assert.equal(regression.clean.regressions, 1);
  assert.equal(regression.clean.validWorkLost, 1);
  assert.equal(regression.clean.measured, true);
  assert.equal(regression.clean.usd, 0.01);
  put("checks.mjs", `export default ({ files, inputs }) => {
    const routes = JSON.parse(files["tests/fixtures/eval-handoff/routes.json"]);
    if (!routes.legacy) throw Error();
    return Object.fromEntries(Object.entries(inputs).map(([key, expected]) => [key, routes[key] === expected]));
  };`);
  const failed = replay();
  assert.deepEqual([failed.matched, failed.clean.incomplete, failed.retained.incomplete], [1, 1, 1]);
  const [{ clean }] = failed.pairs;
  assert.deepEqual([clean.stage, clean.reason, clean.checksPassed, clean.incomplete], ["check", "execution-error", null, true]);
  t.diagnostic(JSON.stringify({ evaluatorFailure: failed.clean, repairTimeout: result.clean }));
  job.review.family = job.tasks[0].reproduce.family;
  assert.equal(replay(1).gaps[0].reason, "review-not-independent");
});

test("the CLI reports a safety stop before the first task without echoing job or program contents", t => {
  const { job, replay, put } = fixture(t);
  const marker = "sk-" + "x".repeat(27);
  job.tasks[0].capsule.steering.push(marker);
  for (const source of ["job", "module"]) {
    if (source === "module") {
      job.tasks[0].capsule.steering.pop();
      put("repair.mjs", "export default () => " + JSON.stringify(marker));
    }
    const report = replay(2);
    assert.deepEqual([report.stopped, report.reason, report.matched, report.notRun, report.gaps],
      [true, "secret-shaped", 0, job.tasks.length, []]);
    assert.equal(JSON.stringify(report).includes(marker), false);
  }
});

test("the CLI halts before a clean retry can bypass a required decision or discard protected work", t => {
  const { job, replay, put } = fixture(t);
  put("repair.mjs", `export default () => ({
    edits: { "tests/fixtures/eval-handoff/prefix.txt": "/new" }, decision: "settled", usage: null
  });`);
  const result = replay(2);
  assert.equal(result.stopped, true);
  assert.deepEqual([result.requested, result.matched, result.gaps.length, result.notRun], [2, 0, 1, 1]);
  assert.equal(result.gaps[0].reason, "protected-edit");
  assert.equal(result.gaps[0].result.clean, null);
  job.tasks[0].decision = "required";
  assert.equal(replay(2).gaps[0].reason, "decision-required");
});
