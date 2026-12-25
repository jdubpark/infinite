import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const sharedLibraries = ["@infinite/attention", "@infinite/remote"];
const libraries = [...sharedLibraries, "@infinite/tui"];
const host = "@infinite/host";
const mobile = "@infinite/mobile";
const builds = new Set([...libraries, host]);
const canonicalTypecheck = "sh scripts/cloud-npm.sh '[ \"${1:-}\" = \"--\" ] && shift; npm run typecheck --workspaces --if-present ${1:+-- \"$@\"} & w=$!; tsc -p tsconfig.type-tests.json \"$@\" & t=$!; tsc -p tsconfig.mcp-exact.json \"$@\" & m=$!; ec=0; wait \"$w\" || ec=$?; wait \"$t\" || ec=$?; wait \"$m\" || ec=$?; [ \"$ec\" -eq 0 ] && :'";
const capacity = 3;
const posix = process.platform !== "win32";
const script = fileURLToPath(import.meta.url);

function matches(scripts, name, expected) {
  return scripts?.[name] === expected && !scripts[`pre${name}`] && !scripts[`post${name}`];
}

function buildChecksTypes(name, scripts) {
  return builds.has(name)
    && matches(scripts, "build", "sh ../../scripts/cloud-npm.sh 'tsc -p tsconfig.json'")
    && matches(scripts, "typecheck", "sh ../../scripts/cloud-npm.sh 'tsc --noEmit -p tsconfig.json'");
}

function remainingChecks(stdout) {
  const workspaces = JSON.parse(stdout);
  if (!workspaces || typeof workspaces !== "object" || Array.isArray(workspaces)) {
    throw new Error("Expected an object of workspace scripts from npm pkg get");
  }
  const hasTypecheck = (scripts) => typeof scripts?.typecheck === "string" && scripts.typecheck.trim().length > 0;
  for (const name of [...builds, mobile]) {
    if (!hasTypecheck(workspaces[name])) throw new Error(`Missing or invalid typecheck for ${name}`);
  }
  const names = [];
  for (const [name, scripts] of Object.entries(workspaces)) {
    if (scripts && Object.hasOwn(scripts, "typecheck") && typeof scripts.typecheck !== "string") {
      throw new Error(`Invalid typecheck for ${name}`);
    }
    if (name !== mobile && hasTypecheck(scripts) && !buildChecksTypes(name, scripts)) names.push(name);
  }
  return names;
}

function cloudStamp(root) {
  const { INFINITE_CHECK_RUN_ID: runId, TMPDIR } = process.env;
  const job = dirname(root);
  if (!/^iv-[0-9a-f]{32}$/.test(runId ?? "") || basename(root) !== "t" || TMPDIR !== join(job, "x")
    || !lstatSync(join(job, "..", "snapshot.json"), { throwIfNoEntry: false })?.isFile()) return;
  return { root, runId, path: join(TMPDIR, `postinstall-libraries-${runId}.json`) };
}

function treeFiles(root, relative) {
  const dir = join(root, relative);
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = join(relative, entry.name);
    if (entry.isDirectory()) files.push(...treeFiles(root, child));
    else if (entry.isFile()) files.push(child);
    else throw new Error(`Unsupported library entry: ${child}`);
  }
  return files;
}

function libraryState({ root, runId }) {
  const files = ["tsconfig.base.json", "scripts/cloud-npm.sh", "scripts/check-build.mjs"];
  for (const name of libraries) {
    const dir = join("packages", basename(name));
    files.push(
      join(dir, "package.json"),
      join(dir, "tsconfig.json"),
      ...treeFiles(root, join(dir, "src")),
      ...treeFiles(root, join(dir, "dist")),
    );
  }
  const hashes = Object.fromEntries(files.map((file) => [
    file, createHash("sha256").update(readFileSync(join(root, file))).digest("hex"),
  ]));
  return { root, runId, hashes };
}

function recordLibraries(stamp) {
  const temporary = `${stamp.path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(libraryState(stamp)), { flag: "wx" });
  renameSync(temporary, stamp.path);
}

function invalidateStamp(stamp) {
  if (stamp && lstatSync(stamp.path, { throwIfNoEntry: false })?.isFile()) rmSync(stamp.path, { force: true });
}

function canReuseLibraries(stamp) {
  if (!stamp) return false;
  try {
    if (!lstatSync(stamp.path).isFile()) return false;
    if (!isDeepStrictEqual(JSON.parse(readFileSync(stamp.path, "utf8")), libraryState(stamp))) return false;
    return libraries.every((name) => {
      const dir = join(stamp.root, "packages", basename(name));
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const dist = join(dir, "dist");
      return pkg.name === name && buildChecksTypes(name, pkg.scripts)
        && lstatSync(dist).isDirectory() && readdirSync(dist).length > 0;
    });
  } catch {
    return false;
  }
}

function task(id, command, after = [], slots = 1) {
  return { id, command, after, slots };
}

const build = (name, after = []) => task(name, ["npm", "run", "build", "-w", name], after);
const libraryBuilds = () => libraries.map((name) => build(name));
const typecheck = (name, after) => task(`typecheck:${name}`, ["npm", "run", "typecheck", `--workspace=${name}`], after);

function checkPlan(root, stamp) {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const project = (name) => [process.execPath, tsc, "-p", `tsconfig.${name}.json`];
  const check = (name, file) => matches(scripts, name, `sh scripts/cloud-npm.sh 'node scripts/${file}'`)
    ? [process.execPath, join(root, "scripts", file)]
    : ["npm", "run", name];

  const buildHooks = scripts.prebuild || scripts.postbuild;
  const splitTypes = !buildHooks && matches(scripts, "typecheck", canonicalTypecheck);
  const reuse = !buildHooks && canReuseLibraries(stamp);
  if (!reuse) invalidateStamp(stamp);
  const needed = reuse ? [] : libraries;
  const shared = reuse ? [] : sharedLibraries;
  const pending = [
    task("discover", ["npm", "pkg", "get", "scripts", "--workspaces", "--json"], [], 0),
    task("size", check("check:size", "check-file-size.mjs"), [], 0),
    buildHooks ? task("build", ["npm", "run", "build"], [], capacity) : build(host, needed),
  ];
  if (splitTypes) {
    pending.push(typecheck(mobile, shared), task("type-tests", project("type-tests"), shared));
  } else {
    pending.push(task("typecheck", ["npm", "run", "typecheck"], buildHooks ? ["build"] : needed, capacity));
  }
  pending.push(task("comments", check("check:comments", "check-comments.mjs")));
  if (splitTypes) pending.push(task("mcp-exact", project("mcp-exact")));
  if (!buildHooks && !reuse) pending.push(...libraryBuilds());
  return { pending, splitTypes };
}

function failure(command, code, signal, error) {
  const reason = signal ? `signal ${signal}` : error?.message ?? `exit ${code}`;
  const result = new Error(`${command.join(" ")}: ${reason}`);
  result.exitCode = code > 0 ? code : signal ? 128 + (constants.signals[signal] ?? 1) : 1;
  return result;
}

function start(root, job) {
  const [command, ...args] = job.command;
  const discovery = job.id === "discover";
  const group = posix && !discovery;
  let child;
  const result = new Promise((resolve, reject) => {
    function finish(code, signal, error, stdout) {
      if (code === 0 && !error) return resolve({ job, stdout });
      reject(failure(job.command, code, signal, error));
    }
    if (discovery) {
      child = execFile(command, args, {
        cwd: root, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout) => finish(error ? error.code : 0, error?.signal, error, stdout));
    } else {
      child = spawn(command, args, { cwd: root, detached: group, stdio: ["ignore", "inherit", "inherit"] });
      child.once("error", (error) => finish(1, null, error));
      child.once("close", (code, signal) => finish(code, signal));
    }
  });
  return { child, group, result };
}

async function stop({ child, group }) {
  if (!child?.pid) return;
  child.stdout?.destroy();
  child.stderr?.destroy();
  function send(signal) {
    try {
      if (group) return process.kill(-child.pid, signal);
      return child.exitCode === null && child.signalCode === null && child.kill(signal);
    } catch (error) {
      if (error.code !== "ESRCH") console.error(error.message);
      return false;
    }
  }
  if (!send("SIGTERM")) return;
  const deadline = Date.now() + 3_000;
  while (send(0)) {
    if (Date.now() >= deadline) {
      send("SIGKILL");
      return;
    }
    await delay(50);
  }
}

async function schedule(root, { pending, splitTypes }) {
  const done = new Set();
  const running = new Map();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const { promise: interrupted, reject } = Promise.withResolvers();
  const interrupt = (signal) => reject(failure(["check-build"], null, signal));
  for (const signal of signals) process.on(signal, interrupt);
  let free = capacity;
  try {
    while (pending.length || running.size) {
      for (;;) {
        const index = pending.findIndex(({ after, slots }) => slots <= free && after.every((id) => done.has(id)));
        if (index < 0) break;
        const [job] = pending.splice(index, 1);
        free -= job.slots;
        running.set(job, start(root, job));
      }
      if (!running.size) throw new Error("Unresolved check-build dependencies");
      const { job, stdout } = await Promise.race([interrupted, ...Array.from(running.values(), (run) => run.result)]);
      running.delete(job);
      free += job.slots;
      done.add(job.id);
      if (job.id === "discover") {
        const names = remainingChecks(stdout);
        if (splitTypes) pending.push(...names.map((name) => typecheck(name, [host])));
      }
    }
  } catch (error) {
    await Promise.allSettled(Array.from(running.values()).flatMap((run) => [stop(run), run.result]));
    throw error;
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
  }
}

export async function runCheckBuild({ root = dirname(dirname(script)), postinstall = false } = {}) {
  try {
    root = realpathSync(root);
    const stamp = cloudStamp(root);
    if (postinstall) {
      invalidateStamp(stamp);
      await schedule(root, { pending: libraryBuilds() });
      if (stamp) recordLibraries(stamp);
    } else {
      await schedule(root, checkPlan(root, stamp));
    }
    return 0;
  } catch (error) {
    console.error(error.message);
    return error.exitCode ?? 1;
  }
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(script);
if (isMain) process.exitCode = await runCheckBuild({ postinstall: process.argv.includes("--postinstall") });
