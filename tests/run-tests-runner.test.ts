import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { buildWorkItems, collectTapFailures, nodeTestCommand, superviseWorker } from "../scripts/run-tests.mjs";

function directory(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "test-runner-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function runFiles(t: TestContext, sources: Record<string, string>, timeoutMs?: number) {
  const cwd = directory(t);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
  for (const [file, source] of Object.entries(sources)) writeFileSync(join(cwd, file), source);
  const { args, env } = nodeTestCommand(Object.keys(sources), timeoutMs);
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ["--test-reporter=tap", ...args], {
    cwd, env, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL",
  });
  assert.ifError(child.error);
  const output = child.stdout + child.stderr;
  assert.equal(child.status, 1, output);
  return { output, pid: child.pid };
}

test("a module that throws after registering a test fails the batch and later files still run", t => {
  const { output } = runFiles(t, {
    "broken.ts": `import { test } from "node:test";
test("first", () => {});
throw new Error("failure during evaluation");`,
    "next.ts": `import { test } from "node:test";
import assert from "node:assert/strict";
test("next", () => assert.equal(process.env.INFINITE_TEST_FILES, undefined));`,
  });
  assert.match(output, /^ok \d+ - first$/m);
  assert.match(output, /^not ok \d+ - broken\.ts \(module load\)$/m);
  assert.match(output, /failure during evaluation/);
  assert.match(output, /^ok \d+ - next$/m);
});

test("a single file runs in the launched process and reports the original TypeScript assertion line", t => {
  const { output, pid } = runFiles(t, {
    "mapped.ts": `import assert from "node:assert/strict";
import { test } from "node:test";
type Sample = {
  value: number;
};
test("worker " + process.pid, () => {
  const sample: Sample = { value: 1 };
  assert.equal(sample.value, 2);
});`,
  });
  assert.match(output, new RegExp(`^not ok \\d+ - worker ${pid}$`, "m"));
  assert.match(output, /mapped\.ts:8:\d+/);
});

test("the Node test timeout applies to asynchronous tests loaded in the worker", t => {
  const { output } = runFiles(t, {
    "slow.ts": `import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
test("async deadline", async t => {
  await setTimeout(5_000, undefined, { signal: t.signal });
});`,
  }, 100);
  assert.match(output, /test timed out after 100ms/);
});

test("the closing list repeats the error of a failed test and leaves out a skipped one", t => {
  const { output } = runFiles(t, {
    "listed.ts": `import assert from "node:assert/strict";
import { test } from "node:test";
test("passes", () => {});
test("skipped", { skip: true }, () => {});
test("breaks", () => assert.equal(1, 2, "the reason in the log"));`,
  });
  const failed: string[] = [];
  collectTapFailures(output, failed);
  assert.equal(failed.length, 1, failed.join("\n"));
  assert.match(failed[0]!, /^breaks\n#     [\s\S]*the reason in the log/);
  assert.ok(failed[0]!.split("\n").every((line, index) => index === 0 || line.startsWith("#     ")));
});

test("the launcher rejects unknown flags before preparing the suite", () => {
  const child = spawnSync(process.execPath, [resolve("scripts/run-tests.mjs"), "--team-typo"], {
    env: { ...process.env, INFINITE_CHECK_RUN_ID: "" },
    encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.match(child.stderr, /Unknown test runner argument: --team-typo/);
  assert.doesNotMatch(child.stdout, /TEST TEMP/);
});

const posix = { skip: process.platform === "win32", timeout: 10_000 };

test("a single file that keeps a handle open after passing still hits the file deadline", posix, async t => {
  const file = join(directory(t), "linger.mjs");
  writeFileSync(file, `import { test } from "node:test";
test("bounded", () => { process.stderr.write("ready"); });
setTimeout(() => {}, 1_600);`);
  const { args, env, processLimitMs } = nodeTestCommand([file], 200);
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ["--test-reporter=tap", ...args], { detached: true, env });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  await once(child.stderr, "data", { signal: t.signal });
  const result = await superviseWorker(child, processLimitMs);
  assert.match(output, /^ok \d+ - bounded$/m);
  assert.equal(result.timedOut, true);
});

async function startWorker(t: TestContext, script: string) {
  const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => {
    if (child.pid && !child.stdout.readableEnded) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
  });
  await once(child.stdout, "data", { signal: t.signal });
  return child;
}

test("the process deadline escalates to SIGKILL when a synchronous loop blocks SIGTERM", posix, async t => {
  const child = await startWorker(t, `
    process.on("SIGTERM", () => {});
    process.stdout.write("ready");
    require("node:vm").runInThisContext("while (true) {}", { timeout: 15_000 });
  `);
  const result = await superviseWorker(child, 200, 150);
  assert.deepEqual(result, { code: null, signal: "SIGKILL", timedOut: true });
});

for (const timedOut of [false, true]) {
  const scenario = timedOut ? "at the deadline" : "before the deadline";
  test(`a worker exiting zero ${scenario} leaves no running group members`, posix, async t => {
    const child = await startWorker(t, `
      process.on("SIGTERM", () => process.exit(0));
      require("node:child_process").spawn(process.execPath, ["-e", \`
        process.on("SIGTERM", () => {});
        process.stdout.write("ready");
        setTimeout(() => process.exit(1), 30_000);
      \`], { stdio: "inherit" });
    `);
    const ended = once(child.stdout, "end");
    const result = superviseWorker(child, timedOut ? 200 : 5_000, 500);
    if (!timedOut) child.kill("SIGTERM");
    assert.deepEqual(await result, { code: 0, signal: null, timedOut });
    await ended;
  });
}

test("the scheduler caps batches at 16 and interleaves them by byte size after ranked suites", t => {
  const cwd = directory(t);
  const files: string[] = [];
  function add(file: string, size: number, source = "void 0;") {
    writeFileSync(join(cwd, file), source.padEnd(size));
    files.push(file);
  }
  add("intent-check.test.ts", 10);
  add("large.test.ts", 250, 'import "node:fs";');
  add("small.test.ts", 235, 'import "node:fs";');
  for (let i = 0; i < 32; i++) add(`tiny-${i}.test.ts`, 10);
  add("a.test.ts", 90);
  add("b.test.ts", 80);
  add("biggest.test.ts", 1_000);
  const items = buildWorkItems(cwd, files, [], []);
  assert.deepEqual(items.map(item => item.file ?? item.size), [
    "intent-check.test.ts", 1_020, "large.test.ts", 240, "small.test.ts", 230,
  ]);
  const batched = items.flatMap(item => item.files ?? []);
  assert.deepEqual(batched.sort(), files.slice(3).sort());
});
