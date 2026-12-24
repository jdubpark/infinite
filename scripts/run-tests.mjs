import { spawn, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, readdirSync, statSync } from "node:fs";
import { availableParallelism, constants, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { memoryTemp, removeTemp } from "./memory-temp.mjs";

const teamOperationFailureFile = "team-operation-failure.test.ts";
const teamCheckStopFiles = ["team-check-stop.test.ts", "team-host-death-survivor.test.ts"];
const mainCheckRealFile = "main-check-real.test.ts";
const processIsolationImage = "buildpack-deps@sha256:c4e7382cc1abefe0bbaaf99324fad5122f9def4d3840fbfad17d3c2fd77b9dc9";
const privateSuites = new Map([
  ["--team-operation-failure", [teamOperationFailureFile]],
  ["--team-check-stop", teamCheckStopFiles],
  ["--team-leftovers", ["team-witness-hold.test.ts", "team-leftover-hold.test.ts"]],
  ["--team-search-host", ["team-search-host-git.test.ts", "team-search-order.test.ts", "activated-search.test.ts"]],
  ["--main-check-real", [mainCheckRealFile]],
  ["--workspace-pool-gc", ["workspace-pool-gc.test.ts"]],
]);
const privateFiles = new Set([...privateSuites.values()].flat());
const requested = [...privateSuites.keys()].filter(flag => process.argv.includes(flag));
if (requested.length > 1) throw new Error("Choose one focused suite at a time.");
const serialFiles = new Set([
  "fuse-callers.test.ts",
  "sprite-worker-resume.test.ts",
  "sync-service.test.ts",
  "tui-runtime-drafts.test.ts",
  "tui-runtime.test.ts",
  "worker-output-flush.test.ts",
]);
const slowFileOrder = [
  "intent-check.test.ts",
  "team-permissions.test.ts",
  "teams-checks-and-mcp.test.ts",
  "teams.test.ts",
  "team-delivery.test.ts",
  "intake-slack.test.ts",
  "reply-deadlines.test.ts",
  "goals.test.ts",
  "intake-e2e.test.ts",
  "intake.test.ts",
  "eval-trial-run.test.ts",
  "linear-tracking.test.ts",
  "client-cli.test.ts",
  "outcome-routes.test.ts",
  "missions-subtasks-and-direction.test.ts",
  "routing-auto-run.test.ts",
  "verdict-goals.test.ts",
  "routing-run.test.ts",
  "eval-validate-run.test.ts",
  "teams-reviewer-and-stall.test.ts",
  "missions-intake-and-followups.test.ts",
  "halt.test.ts",
];
const slowFileRank = new Map(slowFileOrder.map((name, index) => [name, index]));
const PURE_BATCH_SIZE = 16;
const FILE_LIMIT_MS = 15 * 60_000;
const PROCESS_LIMIT_MS = FILE_LIMIT_MS + 60_000;
const fileLimitFlag = `--test-timeout=${FILE_LIMIT_MS}`;
const suiteLimitSeconds = (files) => Math.ceil((files * FILE_LIMIT_MS + 60_000) / 1000);
const processFailure = (label, nodeArgs, child, code, signal) => new Error(child.killed
  ? `${nodeArgs.filter(arg => arg.startsWith("tests/")).join(" ")}: stopped at the ${PROCESS_LIMIT_MS / 60_000} minute process limit`
  : `${label} (${signal ?? code})`);
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
const isolationNoneFlag = nodeMajor > 23 || (nodeMajor === 23 && nodeMinor >= 6)
  ? "--test-isolation=none"
  : "--experimental-test-isolation=none";
const STATEFUL_TEST_PATTERN = new RegExp([
  "node:(?:child_process|http|https|net|dgram|fs|os|worker_threads|module)",
  "\\b(?:node-pty|@playwright/test|registerHooks|createRequire|memoryUsage)\\b",
  "\\bprocess\\.(?:env|chdir|umask|exitCode|kill|on|once|off|stderr|stdout)\\b",
  "Object\\.defineProperty\\s*\\(\\s*process\\b",
  "\\bglobalThis\\b",
  "\\bmock\\.(?:timers|method|module)\\b",
  "\\bsyncBuiltinESMExports\\b",
  "\\bDate\\.now\\s*=",
  "\\bconsole\\.",
  "\\b(?:before|after|beforeEach|afterEach)\\s*\\(",
  "(?:^|\\n)let\\s+",
].join("|"));
const RELATIVE_IMPORT_PATTERN = /(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g;

const checkout = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const testsDirectory = join(checkout, "tests");
const testFiles = readdirSync(testsDirectory)
  .filter((name) => name.endsWith(".test.ts"))
  .sort();
const fileSizes = new Map(testFiles.map((name) => [name, statSync(join(testsDirectory, name)).size]));
const selectedFiles = requested.length ? privateSuites.get(requested[0]) : testFiles;
const isHeavyClusterSuite = (file) =>
  /^(?:client-cli\.|teams(?:-|\.)|missions(?:-|\.)|team-delivery|intake(?:-|\.)|goals\.|halt\.|verdict-|continuity\.|remote-sessions\.)/.test(file);

const compareParallelFiles = (a, b) => {
  const rankA = slowFileRank.get(a) ?? Number.MAX_SAFE_INTEGER;
  const rankB = slowFileRank.get(b) ?? Number.MAX_SAFE_INTEGER;
  if (rankA !== rankB) return rankA - rankB;
  return (fileSizes.get(b) ?? 0) - (fileSizes.get(a) ?? 0) || a.localeCompare(b);
};

const parallelFiles = selectedFiles
  .filter(name => !privateFiles.has(name) && !serialFiles.has(name))
  .sort(compareParallelFiles);
const serial = selectedFiles.filter((name) => serialFiles.has(name));
const workersPerCore = totalmem() >= 11 * 1024 ** 3 ? 2 : 1;
const defaultConcurrency = Math.min(8 * workersPerCore, Math.max(4, availableParallelism() * workersPerCore));
const requestedConcurrency = process.argv.find((arg) => arg.startsWith("--concurrency="))?.split("=", 2)[1]
  ?? process.env.INFINITE_TEST_CONCURRENCY;
const concurrency = requestedConcurrency === undefined ? defaultConcurrency : Number(requestedConcurrency);

if (!Number.isInteger(concurrency) || concurrency < 1) {
  throw new Error("Test concurrency must be a positive integer. Set --concurrency or INFINITE_TEST_CONCURRENCY.");
}
const runId = process.env.INFINITE_CHECK_RUN_ID;
const jobDirectory = dirname(checkout);
if (!/^iv-[0-9a-f]{32}$/.test(runId ?? "") || basename(checkout) !== "t" ||
    process.env.TMPDIR !== join(jobDirectory, "x") ||
    !lstatSync(join(jobDirectory, "..", "snapshot.json"), { throwIfNoEntry: false })?.isFile()) {
  throw new Error("Tests require the verified cloud checkout. Dispatch with infinite-check -- npm test.");
}
const testTemp = process.platform === "linux" ? memoryTemp() : undefined;
if (testTemp) {
  process.env.TMPDIR = testTemp;
  process.once("exit", () => removeTemp(testTemp));
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(128 + constants.signals[signal]));
}
process.stdout.write(`TEST TEMP ${testTemp ? "memory" : "disk"}\n`);
process.env.NODE_COMPILE_CACHE ??= join(jobDirectory, "compile-cache");
process.env.INFINITE_PRECOMPILED_HOST ??=
  lstatSync(join(checkout, "packages/host/dist/cli.js"), { throwIfNoEntry: false })?.isFile() ? "1" : "0";

const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));

function resolveTestImport(fromPath, specifier) {
  const base = resolve(dirname(fromPath), specifier);
  const candidates = base.endsWith(".js")
    ? [base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx", base]
    : [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.js`];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {}
  }
  return undefined;
}

function isPurePath(absPath, memo, visiting) {
  if (memo.has(absPath)) return memo.get(absPath);
  if (visiting.has(absPath)) return false;
  visiting.add(absPath);
  let source;
  try {
    source = readFileSync(absPath, "utf8");
  } catch {
    visiting.delete(absPath);
    memo.set(absPath, false);
    return false;
  }
  if (STATEFUL_TEST_PATTERN.test(source)) {
    visiting.delete(absPath);
    memo.set(absPath, false);
    return false;
  }
  for (const match of source.matchAll(RELATIVE_IMPORT_PATTERN)) {
    const resolved = resolveTestImport(absPath, match[1]);
    if (!resolved) {
      visiting.delete(absPath);
      memo.set(absPath, false);
      return false;
    }
    if (resolved.startsWith(`${testsDirectory}/`) && !isPurePath(resolved, memo, visiting)) {
      visiting.delete(absPath);
      memo.set(absPath, false);
      return false;
    }
  }
  visiting.delete(absPath);
  memo.set(absPath, true);
  return true;
}

function buildWorkItems(files, extraContainers, extraStopFiles) {
  const memo = new Map();
  const singleItems = [];
  const pureFiles = [];
  for (const file of files) {
    const absPath = join(testsDirectory, file);
    const pure = !slowFileRank.has(file) && !isHeavyClusterSuite(file) && isPurePath(absPath, memo, new Set());
    if (pure) {
      pureFiles.push(file);
    } else {
      singleItems.push({
        kind: "file",
        file,
        heavy: isHeavyClusterSuite(file),
      });
    }
  }
  const containerItems = extraContainers.map(file => ({ kind: "container", file, heavy: true }));
  const batchItems = [];
  for (let i = 0; i < pureFiles.length; i += PURE_BATCH_SIZE) {
    batchItems.push({ kind: "batch", files: pureFiles.slice(i, i + PURE_BATCH_SIZE), heavy: false });
  }
  const topSlowCount = singleItems.findIndex(item => !slowFileRank.has(item.file));
  const insertAt = topSlowCount === -1 ? singleItems.length : topSlowCount;
  const stopItems = extraStopFiles.length ? [{ kind: "stop", files: extraStopFiles, heavy: true }] : [];
  return [
    ...stopItems,
    ...singleItems.slice(0, insertAt),
    ...containerItems,
    ...singleItems.slice(insertAt),
    ...batchItems,
  ];
}

function writeStream(stream, data) {
  return new Promise((resolve) => {
    stream.write(data, () => resolve());
  });
}

async function runInPrivateLinuxContainer(file, buffered = false, failed = undefined) {
  if (process.platform !== "linux") return run([file], 1);

  const runnerUid = process.getuid?.() ?? -1;
  const runnerGid = process.getgid?.() ?? -1;
  if (!Number.isInteger(runnerUid) || !Number.isInteger(runnerGid) || runnerUid < 0 || runnerGid < 0) {
    throw new Error("Private process-table tests require a Linux cloud job with a valid UID and GID.");
  }
  const uid = runnerUid === 0 || runnerGid === 0 ? 65534 : runnerUid;
  const gid = runnerUid === 0 || runnerGid === 0 ? 65534 : runnerGid;
  const git = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (git.status !== 0) throw new Error("Unable to read cloud Git version.");
  const nodePath = realpathSync(process.execPath);
  const expectedNode = process.version;
  const expectedGit = git.stdout.trim();
  const shell = `set -eu
. /etc/os-release
[ "$ID" = ubuntu ] && [ "$VERSION_ID" = 24.04 ] || exit 80
[ "$(git --version)" = "$EXPECTED_GIT" ] || exit 81
[ "$(node --version)" = "$EXPECTED_NODE" ] || exit 82
printf 'PROCESS VIEW image=%s distribution=%s/%s node=%s git=%s uid=%s\\n' "$PROCESS_IMAGE" "$ID" "$VERSION_ID" "$(node --version)" "$(git --version)" "$(id -u)"
mkdir -p /tmp/home
exec timeout -k 10 ${suiteLimitSeconds(1)} node --import tsx --test --test-concurrency=1 ${fileLimitFlag} tests/${file}`;
  const args = [
    "run", "--rm", "--init", "--platform", "linux/amd64",
    "--label", `io.infinite.check=${runId}`,
    "--user", `${uid}:${gid}`,
    "--read-only", "--network", "none", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--pids-limit", "256",
    "--tmpfs", "/tmp:rw,exec,nosuid,nodev,mode=1777",
    "--mount", `type=bind,src=${checkout},dst=/checkout,readonly`,
    "--mount", `type=bind,src=${nodePath},dst=/usr/local/bin/node,readonly`,
    "--workdir", "/checkout",
    "--env", "HOME=/tmp/home", "--env", "TMPDIR=/tmp", "--env", "NODE_COMPILE_CACHE=/tmp/compile-cache",
    "--env", `INFINITE_PRECOMPILED_HOST=${process.env.INFINITE_PRECOMPILED_HOST}`, "--env", "TZ=UTC",
    "--env", "LANG=C.UTF-8", "--env", "CI=1", "--env", "GIT_CONFIG_NOSYSTEM=1",
    "--env", "GIT_CONFIG_GLOBAL=/dev/null", "--env", `EXPECTED_NODE=${expectedNode}`,
    "--env", `EXPECTED_GIT=${expectedGit}`, "--env", `PROCESS_IMAGE=${processIsolationImage}`,
    processIsolationImage, "/bin/sh", "-c", shell,
  ];
  await new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: buffered ? ["ignore", "pipe", "pipe"] : "inherit" });
    const out = [];
    const err = [];
    if (buffered) {
      child.stdout.on("data", chunk => out.push(chunk));
      child.stderr.on("data", chunk => err.push(chunk));
    }
    child.once("error", reject);
    child.once("close", (code, signal) => {
      void (async () => {
        if (out.length) {
          const text = Buffer.concat(out).toString("utf8");
          await writeStream(process.stdout, text.endsWith("\n") ? text : `${text}\n`);
          if (failed) collectTapFailures(text, failed);
        }
        if (err.length) await writeStream(process.stderr, Buffer.concat(err));
        if (code === 0) resolve();
        else reject(new Error(`${file}: Private process-table container failed (${signal ?? code})`));
      })();
    });
  });
}

async function runTeamCheckStop(files, buffered = false, failed = undefined) {
  if (process.platform !== "linux") return run(files, 1);

  const uid = process.getuid?.() ?? -1;
  const gid = process.getgid?.() ?? -1;
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 1 || gid < 1) {
    throw new Error("Team check-stop tests require a non-root Linux cloud job with a valid UID and GID.");
  }
  const requiredCommands = ["/usr/bin/sudo", "/usr/bin/unshare", "/usr/bin/setpriv", "/usr/bin/env", "/usr/bin/docker-init", "/bin/sh"];
  if (requiredCommands.some(command => {
    try { realpathSync(command); return false; } catch { return true; }
  })) {
    throw new Error("Team check-stop tests require sudo, unshare, setpriv, env, docker-init, and sh on the Linux cloud guest.");
  }

  const nodePath = realpathSync(process.execPath);
  const helper = fileURLToPath(new URL("./cloud-check/multi-user-tests.sh", import.meta.url));
  const userEnv = [
    `PATH=${process.env.PATH ?? "/usr/bin:/bin"}`,
    `HOME=${process.env.HOME ?? "/tmp"}`,
    `TMPDIR=${process.env.TMPDIR ?? "/tmp"}`,
    `TZ=${process.env.TZ ?? "UTC"}`,
    `LANG=${process.env.LANG ?? "C.UTF-8"}`,
    "CI=1",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_TERMINAL_PROMPT=0",
    "GIT_OPTIONAL_LOCKS=0",
    ...(process.env.NODE_COMPILE_CACHE ? [`NODE_COMPILE_CACHE=${process.env.NODE_COMPILE_CACHE}`] : []),
    ...(process.env.INFINITE_PRECOMPILED_HOST ? [`INFINITE_PRECOMPILED_HOST=${process.env.INFINITE_PRECOMPILED_HOST}`] : []),
    ...(process.env.INFINITE_TEST_STAGING_ROOT ? [`INFINITE_TEST_STAGING_ROOT=${process.env.INFINITE_TEST_STAGING_ROOT}`] : []),
    ...(process.env.XDG_RUNTIME_DIR ? [`XDG_RUNTIME_DIR=${process.env.XDG_RUNTIME_DIR}`] : []),
  ];
  const args = [
    "-n", "--", "/usr/bin/unshare", "--pid", "--fork", "--mount-proc", "--propagation", "private", "--kill-child=KILL", "--",
    "/usr/bin/setpriv", `--reuid=${uid}`, `--regid=${gid}`, "--init-groups", "--",
    "/usr/bin/env", "-i", ...userEnv, "/usr/bin/docker-init", "--", "/bin/sh", helper, nodePath, String(suiteLimitSeconds(files.length)), fileLimitFlag, ...files.map(file => `tests/${file}`),
  ];
  await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sudo", args, { cwd: checkout, stdio: buffered ? ["ignore", "pipe", "pipe"] : "inherit" });
    const out = [];
    const err = [];
    child.stdout?.on("data", chunk => out.push(chunk));
    child.stderr?.on("data", chunk => err.push(chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      void (async () => {
        if (out.length) {
          const text = Buffer.concat(out).toString("utf8");
          await writeStream(process.stdout, text.endsWith("\n") ? text : `${text}\n`);
          if (failed) collectTapFailures(text, failed);
        }
        if (err.length) await writeStream(process.stderr, Buffer.concat(err));
        if (code === 0) resolve();
        else reject(new Error(`Private team check-stop namespace failed (${signal ?? code})`));
      })();
    });
  });
}

function collectTapFailures(text, failed) {
  for (const line of text.split("\n")) {
    const name = /^\s*not ok \d+ - (.*)$/.exec(line)?.[1];
    if (name !== undefined && !/ # (?:SKIP|TODO)\b/i.test(name)) failed.push(name);
  }
}

async function runNodeTestArgs(label, nodeArgs, buffered, failed) {
  if (!buffered) {
    const report = !process.stdout.isTTY;
    const child = spawn(process.execPath, nodeArgs, {
      stdio: ["inherit", report ? "pipe" : "inherit", "inherit"],
      timeout: PROCESS_LIMIT_MS,
    });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve([code, signal]));
    });
    let lines;
    let linesClosed;
    if (report) {
      child.stdout.on("error", () => {});
      lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        process.stdout.write(`${line}\n`);
        const name = /^\s*not ok \d+ - (.*)$/.exec(line)?.[1];
        if (name !== undefined && !/ # (?:SKIP|TODO)\b/i.test(name)) failed.push(name);
      });
      linesClosed = new Promise((resolve) => {
        lines.once("close", resolve);
        lines.once("error", resolve);
      });
    }
    const [code, signal] = await exited;
    if (linesClosed) {
      const drainTimer = setTimeout(() => {
        lines.close();
        child.stdout.destroy();
      }, 500);
      drainTimer.unref();
      await linesClosed;
      clearTimeout(drainTimer);
    }
    if (code !== 0 || child.killed) throw processFailure(label, nodeArgs, child, code, signal);
    return;
  }

  const child = spawn(process.execPath, nodeArgs, {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: PROCESS_LIMIT_MS,
  });
  const out = [];
  const err = [];
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stdout.on("data", (chunk) => out.push(chunk));
  child.stderr.on("data", (chunk) => err.push(chunk));
  const streamDone = (stream) => new Promise((resolve) => {
    stream.once("close", resolve);
    stream.once("error", resolve);
  });
  const pipesClosed = Promise.all([streamDone(child.stdout), streamDone(child.stderr)]);
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
  });
  const drainTimer = setTimeout(() => {
    child.stdout.destroy();
    child.stderr.destroy();
  }, 500);
  drainTimer.unref();
  await pipesClosed;
  clearTimeout(drainTimer);
  if (out.length) {
    const text = Buffer.concat(out).toString("utf8");
    await writeStream(process.stdout, text.endsWith("\n") ? text : `${text}\n`);
    collectTapFailures(text, failed);
  }
  if (err.length) await writeStream(process.stderr, Buffer.concat(err));
  if (code !== 0 || child.killed) throw processFailure(label, nodeArgs, child, code, signal);
}

async function runWorkItems(items, fileConcurrency) {
  const slots = Math.min(fileConcurrency, items.length);
  const heavyLimit = Math.max(2, Math.ceil(slots / 2));
  const buffered = slots > 1;
  const failed = [];
  const failedFiles = [];
  const remaining = [...items];
  let activeHeavy = 0;
  const waiters = [];
  const wakeWaiters = () => {
    while (waiters.length) waiters.shift()();
  };
  const nextItem = async () => {
    while (remaining.length > 0) {
      const idx = activeHeavy < heavyLimit ? 0 : remaining.findIndex((candidate) => !candidate.heavy);
      if (idx >= 0) {
        const [picked] = remaining.splice(idx, 1);
        if (picked.heavy) activeHeavy += 1;
        return picked;
      }
      await new Promise((resolve) => waiters.push(resolve));
    }
    return undefined;
  };
  const workers = Array.from({ length: slots }, async () => {
    for (;;) {
      const item = await nextItem();
      if (item === undefined) break;
      try {
        if (item.kind === "stop") {
          await runTeamCheckStop(item.files, buffered, failed);
        } else if (item.kind === "container") {
          await runInPrivateLinuxContainer(item.file, buffered, failed);
        } else if (item.kind === "batch") {
          await runNodeTestArgs(
            `batch[${item.files[0]}..${item.files[item.files.length - 1]}]`,
            [tsx, "--test", isolationNoneFlag, "--test-concurrency=1", fileLimitFlag, ...item.files.map(file => `tests/${file}`)],
            buffered,
            failed,
          );
        } else {
          await runNodeTestArgs(
            item.file,
            [tsx, "--test", "--test-concurrency=1", fileLimitFlag, `tests/${item.file}`],
            buffered,
            failed,
          );
        }
      } catch (error) {
        failedFiles.push(error instanceof Error ? error.message : String(error));
      } finally {
        if (item.heavy) {
          activeHeavy -= 1;
          wakeWaiters();
        }
      }
    }
  });
  await Promise.all(workers);
  if (failed.length) await writeStream(process.stdout, `# failed tests (${failed.length}):\n${failed.map((name) => `#   ${name}`).join("\n")}\n`);
  if (failedFiles.length) throw new Error(`Test process failed (${failedFiles.join(", ")})`);
}

async function run(files, fileConcurrency) {
  const items = files.map(file => ({ kind: "file", file, heavy: isHeavyClusterSuite(file) }));
  await runWorkItems(items, fileConcurrency);
}

async function runContainerPool(files, maxConcurrency) {
  const slots = process.platform === "linux" ? Math.min(maxConcurrency, files.length) : 1;
  const buffered = slots > 1;
  const failed = [];
  const failures = [];
  let nextIndex = 0;
  const workers = Array.from({ length: slots }, async () => {
    while (nextIndex < files.length) {
      const file = files[nextIndex];
      nextIndex += 1;
      try {
        await runInPrivateLinuxContainer(file, buffered, failed);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : `${file}: ${String(error)}`);
      }
    }
  });
  await Promise.all(workers);
  if (failed.length) await writeStream(process.stdout, `# failed tests (${failed.length}):\n${failed.map((name) => `#   ${name}`).join("\n")}\n`);
  if (failures.length) throw new Error(`Private process-table container failed (${failures.join("; ")})`);
}

const stopFiles = selectedFiles.filter(file => teamCheckStopFiles.includes(file));
const containerFiles = selectedFiles.filter(file => !teamCheckStopFiles.includes(file) && privateFiles.has(file));
const overlapContainers = process.platform === "linux" && parallelFiles.length > 0 && containerFiles.length > 0;
const overlapStopFiles = process.platform === "linux" && parallelFiles.length > 0 && stopFiles.length > 0;
try {
  if (stopFiles.length && !overlapStopFiles) await runTeamCheckStop(stopFiles);
  if (parallelFiles.length) {
    const items = buildWorkItems(parallelFiles, overlapContainers ? containerFiles : [], overlapStopFiles ? stopFiles : []);
    await runWorkItems(items, concurrency);
  }
  if (serial.length) await run(serial, 1);
  if (!overlapContainers && containerFiles.length) await runContainerPool(containerFiles, concurrency);
} catch (error) {
  await writeStream(process.stderr, `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
}
