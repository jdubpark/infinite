import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const sharedLibraries = ["@infinite/attention", "@infinite/remote"];
const libraries = [...sharedLibraries, "@infinite/tui"];
const host = "@infinite/host";
const mobile = "@infinite/mobile";
const builds = new Set([...libraries, host]);
const canonicalBuild = "sh scripts/cloud-npm.sh 'npm run build -w @infinite/remote & r=$!; { npm run build -w @infinite/attention && npm run build -w @infinite/tui; } & u=$!; ec=0; wait \"$r\" || ec=$?; wait \"$u\" || ec=$?; [ \"$ec\" -eq 0 ] || exit \"$ec\"; npm run build -w @infinite/host || exit $?; :'";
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

function canRecordLibraries(root) {
  try {
    const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
    const base = read("tsconfig.base.json");
    if (Object.keys(base).some((key) => key !== "compilerOptions")) return false;
    return libraries.every((name) => {
      const dir = join("packages", basename(name));
      const pkg = read(join(dir, "package.json"));
      const config = read(join(dir, "tsconfig.json"));
      const options = { ...base.compilerOptions, ...config.compilerOptions };
      return pkg.name === name && buildChecksTypes(name, pkg.scripts)
        && config.extends === "../../tsconfig.base.json" && !config.files && !config.references
        && isDeepStrictEqual(config.include, ["src/**/*.ts"])
        && !options.incremental && !options.composite && !options.noEmit && !options.emitDeclarationOnly
        && !options.declarationDir && !options.outFile && !options.noCheck
        && options.rootDir === "src" && options.outDir === "dist" && options.declaration === true;
    });
  } catch {
    return false;
  }
}

function resolutionLayout(root, parents) {
  const hash = createHash("sha256");
  const directories = new Set(parents);
  for (const dir of directories) {
    const entries = readdirSync(join(root, dir), { withFileTypes: true });
    hash.update(JSON.stringify([dir, entries.map((entry) => entry.name)]));
    const installed = dir.split(sep).includes("node_modules");
    for (const entry of entries) {
      if (entry.isDirectory() && (installed || entry.name === "node_modules")) directories.add(join(dir, entry.name));
    }
  }
  return hash.digest("hex");
}

function libraryState({ root, runId }, inputs) {
  const files = ["package.json", "tsconfig.base.json", "scripts/cloud-npm.sh", "scripts/check-build.mjs"];
  const parents = new Set(["."]);
  for (const file of inputs) {
    if (isAbsolute(file) || !realpathSync(join(root, file)).startsWith(root + sep)) throw new Error("External compiler input");
    files.push(file);
    for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) parents.add(dir);
  }
  for (const dir of parents) {
    const path = join(dir, "package.json");
    if (lstatSync(join(root, path), { throwIfNoEntry: false })) files.push(path);
  }
  for (const name of libraries) {
    const dir = join("packages", basename(name));
    files.push(
      join(dir, "package.json"),
      join(dir, "tsconfig.json"),
      ...treeFiles(root, join(dir, "src")),
      ...treeFiles(root, join(dir, "dist")),
    );
  }
  const hashes = Object.fromEntries(Array.from(new Set(files), (file) => [
    file, createHash("sha256").update(readFileSync(join(root, file))).digest("hex"),
  ]));
  return { root, runId, inputs, hashes, layout: resolutionLayout(root, parents) };
}

function recordLibraries(stamp, jobs) {
  const temporary = `${stamp.path}.${process.pid}.tmp`;
  try {
    const inputs = new Set();
    for (const { id, list } of jobs) {
      if (!list.every(isAbsolute) || !list.includes(join(stamp.root, "packages", basename(id), "src/index.ts"))) return;
      for (const file of list) inputs.add(relative(stamp.root, file));
    }
    writeFileSync(temporary, JSON.stringify(libraryState(stamp, [...inputs])), { flag: "wx" });
    renameSync(temporary, stamp.path);
  } catch (error) {
    console.warn("Library builds will run again:", error.message);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function invalidateStamp(stamp) {
  if (stamp && lstatSync(stamp.path, { throwIfNoEntry: false })?.isFile()) rmSync(stamp.path, { force: true });
}

function canReuseLibraries(stamp) {
  if (!stamp) return false;
  try {
    if (!lstatSync(stamp.path).isFile()) return false;
    const recorded = JSON.parse(readFileSync(stamp.path, "utf8"));
    if (!Array.isArray(recorded.inputs) || !recorded.inputs.length
      || !isDeepStrictEqual(recorded, libraryState(stamp, recorded.inputs))) return false;
    return libraries.every((name) => {
      const dir = join(stamp.root, "packages", basename(name));
      const dist = join(dir, "dist");
      return lstatSync(dist).isDirectory()
        && lstatSync(join(dist, "index.d.ts")).isFile() && lstatSync(join(dist, "index.js")).isFile();
    });
  } catch {
    return false;
  }
}

function task(id, command, after = [], slots = 1) {
  return { id, command, after, slots };
}

const build = (name, after = []) => task(name, ["npm", "run", "build", "-w", name], after);
const libraryBuilds = () => [...sharedLibraries.map((name) => build(name)), build("@infinite/tui", ["@infinite/attention"])];
const typecheck = (name, after) => task(`typecheck:${name}`, ["npm", "run", "typecheck", `--workspace=${name}`], after);

function checkPlan(root, stamp) {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const project = (name) => [process.execPath, tsc, "-p", `tsconfig.${name}.json`];
  const check = (name, file) => matches(scripts, name, `sh scripts/cloud-npm.sh 'node scripts/${file}'`)
    ? [process.execPath, join(root, "scripts", file)]
    : ["npm", "run", name];

  const customBuild = !matches(scripts, "build", canonicalBuild);
  const splitTypes = !customBuild && matches(scripts, "typecheck", canonicalTypecheck);
  const reuse = !customBuild && canReuseLibraries(stamp);
  if (!reuse) invalidateStamp(stamp);
  const needed = reuse ? [] : libraries;
  const shared = reuse ? [] : sharedLibraries;
  const pending = [
    task("discover", ["npm", "pkg", "get", "scripts", "--workspaces", "--json"], [], 0),
    task("size", check("check:size", "check-file-size.mjs"), [], 0),
    customBuild ? task("build", ["npm", "run", "build"], [], capacity) : build(host, needed),
  ];
  if (splitTypes) {
    pending.push(typecheck(mobile, shared), task("type-tests", project("type-tests"), shared));
  } else {
    pending.push(task("typecheck", ["npm", "run", "typecheck"], customBuild ? ["build"] : needed, capacity));
  }
  pending.push(task("comments", check("check:comments", "check-comments.mjs")));
  if (splitTypes) pending.push(task("mcp-exact", project("mcp-exact")));
  if (!customBuild && !reuse) pending.push(...libraryBuilds());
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
      child = spawn(command, args, { cwd: root, detached: group, stdio: ["ignore", job.list ? "pipe" : "inherit", "inherit"] });
      if (job.list) createInterface({ input: child.stdout }).on("line", (line) => job.list.push(line));
      child.once("error", (error) => finish(1, null, error));
      child.once("close", (code, signal) => {
        if (code !== 0 && job.list?.length) console.log(job.list.join("\n"));
        finish(code, signal);
      });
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
      const jobs = libraryBuilds();
      const record = stamp && canRecordLibraries(root);
      if (record) {
        for (const job of jobs) {
          job.command.push("--silent", "--", "--listFiles");
          job.list = [];
        }
      }
      await schedule(root, { pending: [...jobs] });
      if (record) recordLibraries(stamp, jobs);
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
