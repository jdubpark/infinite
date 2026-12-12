import { spawn, spawnSync } from "node:child_process";
import { lstatSync, realpathSync, readdirSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const teamOperationFailureFile = "team-operation-failure.test.ts";
const teamCheckStopFiles = ["team-check-stop.test.ts", "team-host-death-survivor.test.ts"];
const mainCheckRealFile = "main-check-real.test.ts";
const processIsolationImage = "buildpack-deps@sha256:c4e7382cc1abefe0bbaaf99324fad5122f9def4d3840fbfad17d3c2fd77b9dc9";
const privateSuites = new Map([
  ["--team-operation-failure", [teamOperationFailureFile]],
  ["--team-check-stop", teamCheckStopFiles],
  ["--team-leftovers", ["team-witness-hold.test.ts", "team-leftover-hold.test.ts"]],
  ["--main-check-real", [mainCheckRealFile]],
]);
const privateFiles = new Set([...privateSuites.values()].flat());
const requested = [...privateSuites.keys()].filter(flag => process.argv.includes(flag));
if (requested.length > 1) throw new Error("Choose one focused suite at a time.");
const serialFiles = new Set(["client-cli.test.ts"]);
const checkout = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const testsDirectory = join(checkout, "tests");
const testFiles = readdirSync(testsDirectory)
  .filter((name) => name.endsWith(".test.ts"))
  .sort();
const fileSizes = new Map(testFiles.map((name) => [name, statSync(join(testsDirectory, name)).size]));
const selectedFiles = requested.length ? privateSuites.get(requested[0]) : testFiles;
const parallelFiles = selectedFiles
  .filter(name => !privateFiles.has(name) && !serialFiles.has(name))
  .sort((a, b) => (fileSizes.get(b) ?? 0) - (fileSizes.get(a) ?? 0) || a.localeCompare(b));
const serial = selectedFiles.filter((name) => serialFiles.has(name));
const defaultConcurrency = Math.min(8, Math.max(4, availableParallelism()));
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
process.env.NODE_COMPILE_CACHE ??= join(jobDirectory, "compile-cache");
process.env.INFINITE_PRECOMPILED_HOST ??=
  lstatSync(join(checkout, "packages/host/dist/cli.js"), { throwIfNoEntry: false })?.isFile() ? "1" : "0";

const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));

function writeStream(stream, data) {
  return new Promise((resolve) => {
    stream.write(data, () => resolve());
  });
}

async function runInPrivateLinuxContainer(file, buffered = false) {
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
exec node --import tsx --test --test-concurrency=1 tests/${file}`;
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
        if (out.length) await writeStream(process.stdout, Buffer.concat(out));
        if (err.length) await writeStream(process.stderr, Buffer.concat(err));
        if (code === 0) resolve();
        else reject(new Error(`Private process-table container failed (${signal ?? code})`));
      })();
    });
  });
}

async function runTeamCheckStop(files) {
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
    "/usr/bin/env", "-i", ...userEnv, "/usr/bin/docker-init", "--", "/bin/sh", helper, nodePath, ...files.map(file => `tests/${file}`),
  ];
  await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sudo", args, { cwd: checkout, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Private team check-stop namespace failed (${signal ?? code})`));
    });
  });
}

function collectTapFailures(text, failed) {
  for (const line of text.split("\n")) {
    const name = /^\s*not ok \d+ - (.*)$/.exec(line)?.[1];
    if (name !== undefined && !/ # (?:SKIP|TODO)\b/i.test(name)) failed.push(name);
  }
}

async function runSingleTestFile(file, buffered, failed) {
  if (!buffered) {
    const report = !process.stdout.isTTY;
    const child = spawn(process.execPath, [tsx, "--test", "--test-concurrency=1", `tests/${file}`], {
      stdio: ["inherit", report ? "pipe" : "inherit", "inherit"],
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
    if (code !== 0) throw new Error(`${file} (${signal ?? code})`);
    return;
  }

  const child = spawn(process.execPath, [tsx, "--test", "--test-concurrency=1", `tests/${file}`], {
    stdio: ["ignore", "pipe", "pipe"],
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
  if (code !== 0) throw new Error(`${file} (${signal ?? code})`);
}

const isHeavyClusterSuite = (file) =>
  /^(?:teams(?:-|\.)|missions(?:-|\.)|team-delivery|intake(?:-|\.)|goals\.|halt\.|verdict-|continuity\.|remote-sessions\.)/.test(file);

async function run(files, fileConcurrency) {
  const slots = Math.min(fileConcurrency, files.length);
  const heavyLimit = Math.max(2, Math.ceil(slots / 2));
  const buffered = slots > 1;
  const failed = [];
  const failedFiles = [];
  const remaining = [...files];
  let activeHeavy = 0;
  const waiters = [];
  const wakeWaiters = () => {
    while (waiters.length) waiters.shift()();
  };
  const nextFile = async () => {
    while (remaining.length > 0) {
      const idx = activeHeavy < heavyLimit ? 0 : remaining.findIndex((candidate) => !isHeavyClusterSuite(candidate));
      if (idx >= 0) {
        const [picked] = remaining.splice(idx, 1);
        if (isHeavyClusterSuite(picked)) activeHeavy += 1;
        return picked;
      }
      await new Promise((resolve) => waiters.push(resolve));
    }
    return undefined;
  };
  const workers = Array.from({ length: slots }, async () => {
    for (;;) {
      const file = await nextFile();
      if (file === undefined) break;
      try {
        await runSingleTestFile(file, buffered, failed);
      } catch (error) {
        failedFiles.push(error instanceof Error ? error.message : `${file} (${String(error)})`);
      } finally {
        if (isHeavyClusterSuite(file)) {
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

async function runContainerPool(files, maxConcurrency) {
  const slots = process.platform === "linux" ? Math.min(maxConcurrency, files.length) : 1;
  const buffered = slots > 1;
  const failures = [];
  let nextIndex = 0;
  const workers = Array.from({ length: slots }, async () => {
    while (nextIndex < files.length) {
      const file = files[nextIndex];
      nextIndex += 1;
      try {
        await runInPrivateLinuxContainer(file, buffered);
      } catch (error) {
        failures.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });
  await Promise.all(workers);
  if (failures.length) throw new Error(`Private process-table container failed (${failures.join("; ")})`);
}

const stopFiles = selectedFiles.filter(file => teamCheckStopFiles.includes(file));
const containerFiles = selectedFiles.filter(file => !teamCheckStopFiles.includes(file) && privateFiles.has(file));
try {
  if (stopFiles.length) await runTeamCheckStop(stopFiles);
  if (parallelFiles.length) await run(parallelFiles, concurrency);
  if (serial.length) await run(serial, 1);
  if (containerFiles.length) await runContainerPool(containerFiles, concurrency);
} catch (error) {
  await writeStream(process.stderr, `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
}
