#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    instance: { type: "string" },
    port: { type: "string" },
    evidence: { type: "string" },
    profile: { type: "string" },
  },
});

const command = positionals[0];
const COMMANDS = ["doctor", "claim", "configure", "cleanup"];
if (!COMMANDS.includes(command)) fail(`Command must be one of ${COMMANDS.join(", ")}`);
if (!values.instance) fail("Pass --instance DIR (the instance directory from the launch step)");
const RESERVED_PORT = 4780;
const instance = resolve(values.instance);
const configFile = join(instance, "config.json");
if (!existsSync(configFile) && !["cleanup", "claim"].includes(command)) fail(`No config.json in ${instance}; nothing to ${command}`);
const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
const port = Number(values.port ?? config.port);
if (port === RESERVED_PORT) fail(`Refusing port ${RESERVED_PORT}: it is reserved and no verification command may use it`);
if (values.port !== undefined && config.port !== undefined && Number(values.port) !== Number(config.port)) {
  fail(`--port ${values.port} does not match the instance's configured port ${config.port}; refusing before any request`);
}
const origin = `http://127.0.0.1:${port}`;
const evidence = resolve(values.evidence ?? join(dirname(instance), "evidence"));
const pidFile = join(instance, "server.pid");
const runDirFile = join(instance, "run-dir");
const serverPid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : NaN;
const runDir = existsSync(runDirFile) ? readFileSync(runDirFile, "utf8").trim() : "";

function fail(message) {
  console.error(message);
  process.exit(1);
}

let devices;
function deviceKeys() {
  if (devices === undefined) devices = JSON.parse(readFileSync(join(instance, "devices.json"), "utf8"));
  return devices;
}
const ownerKey = () => deviceKeys().owner;
const redact = (text) => {
  const secrets = existsSync(join(instance, "devices.json")) ? Object.values(deviceKeys()).filter((value) => typeof value === "string" && value) : [];
  return secrets.reduce((out, secret) => out.split(secret).join("[device key]"), String(text));
};

async function api(path, { auth = true, method = "GET", body } = {}) {
  assertTarget();
  const headers = auth ? { authorization: `Bearer ${ownerKey()}` } : {};
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(`${origin}${path}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: response.status, json: await response.json().catch(() => null) };
}

function assertTarget() {
  if (port === RESERVED_PORT || !Number.isInteger(port)) throw new Error(`refusing request to port ${values.port ?? config.port ?? "unknown"}`);
  if (Number(config.port) !== port) throw new Error(`port ${port} is not the instance's configured port ${config.port}`);
  if (!isThisInstance(processNow(serverPid))) throw new Error("the recorded API process is not this instance; nothing sent");
  if (!listeners().includes(serverPid)) throw new Error(`the instance process ${serverPid} is not listening on ${port}; nothing sent`);
}

function listeners() {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], { encoding: "utf8" });
    return out.split("\n").filter((line) => line.startsWith("p")).map((line) => Number(line.slice(1)));
  } catch {
    return [];
  }
}

const PS_ROW = /^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/;
function psRows(args) {
  try {
    const out = execFileSync("ps", args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").flatMap((line) => {
      const match = line.trim().match(PS_ROW);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), args: match[4], identity: `${match[3].replace(/\s+/g, " ")} ${match[4]}` }] : [];
    });
  } catch {
    return [];
  }
}
const processTable = () => psRows(["-axo", "pid=,ppid=,lstart=,args="]);
const processNow = (pid) => (Number.isInteger(pid) ? psRows(["-o", "pid=,ppid=,lstart=,args=", "-p", String(pid)])[0] : undefined);

function openNames(pid, flags) {
  try {
    const out = execFileSync("lsof", ["-nP", "-a", ...flags, "-p", String(pid), "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
  } catch {
    return [];
  }
}

function instanceProcesses() {
  const table = processTable();
  const runDirs = [runDir, existsSync(runDir) ? realpathSync(runDir) : ""].filter(Boolean);
  const found = new Set();
  for (const entry of table) {
    if (entry.pid === serverPid || entry.pid === process.pid) continue;
    if (!/packages\/host\/(src|dist)\/worker\.(ts|js)\b/.test(entry.args)) continue;
    if (openNames(entry.pid, ["-U"]).some((name) => runDirs.some((dir) => name.startsWith(`${dir}/`)))) found.add(entry.pid);
  }
  const queue = [...found];
  while (queue.length) {
    const parent = queue.pop();
    for (const child of table) {
      if (child.ppid === parent && !found.has(child.pid)) {
        found.add(child.pid);
        queue.push(child.pid);
      }
    }
  }
  found.delete(serverPid);
  found.delete(process.pid);
  const rows = new Map(table.map((entry) => [entry.pid, entry]));
  return [...found].map((pid) => rows.get(pid)).filter(Boolean);
}

const unchanged = (entry) => processNow(entry.pid)?.identity === entry.identity;

const signalIfUnchanged = (entry, name) => {
  if (!unchanged(entry)) return false;
  try {
    process.kill(entry.pid, name);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  return true;
};

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

async function waitForExit(entries, timeoutMs) {
  const running = (entry) => alive(entry.pid) && unchanged(entry);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && entries.some(running)) await new Promise((done) => setTimeout(done, 200));
  return entries.filter(running);
}

async function stopAll(entries, note) {
  if (!entries.length) return note("instance processes: none");
  note(`instance processes found: ${entries.map((entry) => entry.pid).join(",")}`);
  const stillRunning = await waitForExit(entries, 10000);
  for (const entry of stillRunning) if (signalIfUnchanged(entry, "SIGTERM")) note(`process ${entry.pid} still running; sent SIGTERM`);
  for (const entry of await waitForExit(stillRunning, 5000)) if (signalIfUnchanged(entry, "SIGKILL")) note(`process ${entry.pid} ignored SIGTERM; sent SIGKILL`);
}

const isThisInstance = (entry) => Boolean(entry?.args.includes(`--config ${configFile}`));
const ownsThisInstance = (pid) => isThisInstance(processNow(pid));

async function doctor() {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok, detail });
  check("server.pid recorded", Number.isInteger(serverPid), Number.isInteger(serverPid) ? `pid ${serverPid}` : "missing");
  check("process is this instance", ownsThisInstance(serverPid), ownsThisInstance(serverPid) ? "config path matches" : "no matching process");
  check("port owned by that process", listeners().includes(serverPid), `listeners on ${port}: ${listeners().join(",") || "none"}`);
  const anonymous = await api("/api/me", { auth: false }).catch((error) => ({ status: redact(error.message) }));
  check("unauthenticated /api/me refused", anonymous.status === 401, `status ${anonymous.status}`);
  const me = await api("/api/me").catch((error) => ({ status: redact(error.message), json: null }));
  check("owner key accepted", me.status === 200 && me.json?.role === "owner", `status ${me.status}, role ${me.json?.role ?? "none"}, environment ${me.json?.environment ?? "none"}`);
  const sessions = await api("/api/sessions").catch(() => ({ status: 0, json: null }));
  check("session list readable", sessions.status === 200, `status ${sessions.status}, sessions ${sessions.json?.sessions?.length ?? "n/a"}`);
  check("host CLI built", existsSync(join(repoRoot, "packages/host/dist/cli.js")), "packages/host/dist/cli.js");
  for (const line of checks) console.log(`${line.ok ? "ok  " : "FAIL"} ${line.name}: ${line.detail}`);
  const failed = checks.filter((line) => !line.ok).length;
  console.log(failed ? `doctor: ${failed} check(s) failed` : "doctor: ok");
  process.exit(failed ? 1 : 0);
}

const TEAM_TERMINAL = ["ready-for-review", "merged", "no-change", "cancelled"];
const GOAL_TERMINAL = ["ready-for-review", "no-opportunity", "limit-reached", "cancelled", "achieved"];

const TEAM_LINEUP = {
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  implementers: [{ id: "light", label: "Light worker", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" }],
  escalations: [{ id: "strong", label: "Strong worker", provider: "codex", model: "gpt-6.3-astra", effort: "xhigh", tier: "strong" }],
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
};
const TEAM_CHECK = [
  'import assert from "node:assert/strict";',
  'import { readFileSync } from "node:fs";',
  'assert.match(readFileSync("a.txt", "utf8"), /^revision [1-9][0-9]*\\n$/);',
  'assert.equal(readFileSync("a.txt", "utf8"), readFileSync("b.txt", "utf8"));',
].join("\n") + "\n";
const GOAL_CHECK = [
  'import assert from "node:assert/strict";',
  'import { readFileSync } from "node:fs";',
  'const progress = JSON.parse(readFileSync("features/progress.json", "utf8"));',
  'assert.deepEqual(Object.keys(progress), ["completed"]);',
  'assert.ok(Number.isInteger(progress.completed) && progress.completed >= 1 && progress.completed <= 2);',
].join("\n") + "\n";

function createProject(directory, profile) {
  const files = profile === "teams"
    ? { "original.txt": "The configured project remains unchanged.\n", "check.mjs": TEAM_CHECK }
    : { "features/progress.json": '{"completed":0}\n', "check.mjs": GOAL_CHECK };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, name), content);
  }
  const git = (...args) => execFileSync("git", ["-c", "user.name=Verification", "-c", "user.email=verify@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "--initial-branch=main");
  git("add", ...Object.keys(files));
  git("commit", "-m", "Verification project");
}

const OWNERSHIP = "ownership.json";
const FIXTURES = join(repoRoot, "tests/fixtures");

function insideInstance(realInstance, path) {
  if (!existsSync(path) || lstatSync(path).isSymbolicLink()) return false;
  const real = realpathSync(path);
  return real === realInstance || real.startsWith(realInstance + sep);
}

function readReceipt() {
  const file = join(instance, OWNERSHIP);
  if (!existsSync(file) || lstatSync(file).isSymbolicLink()) return undefined;
  return JSON.parse(readFileSync(file, "utf8"));
}

function claim() {
  if (!Number.isInteger(port) || port === RESERVED_PORT) fail(`claim needs a port other than ${RESERVED_PORT}`);
  if (existsSync(instance) && (lstatSync(instance).isSymbolicLink() || readdirSync(instance).length)) {
    fail(`refusing to claim ${instance}: it exists and is not an empty directory`);
  }
  if (listeners().length) fail(`refusing to claim: port ${port} already has a listener`);
  mkdirSync(instance, { recursive: true, mode: 0o700 });
  const runDir = mkdtempSync("/tmp/iv-");
  writeFileSync(join(instance, "run-dir"), runDir + "\n", { mode: 0o600 });
  const receipt = {
    harness: "verify-infinite",
    token: randomUUID(),
    instance: realpathSync(instance),
    runDir,
    port,
    profile: values.profile ?? null,
    state: "claimed",
    claimedAt: new Date().toISOString(),
  };
  writeFileSync(join(instance, OWNERSHIP), JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
  console.log(`claimed ${instance} for port ${port}`);
}

function configure() {
  const profile = values.profile;
  if (!["teams", "goals"].includes(profile)) fail("Pass --profile teams or --profile goals");
  if (lstatSync(instance).isSymbolicLink()) fail("refusing: the instance directory is a symbolic link");
  const realInstance = realpathSync(instance);
  const receipt = readReceipt();
  if (!receipt || receipt.harness !== "verify-infinite" || typeof receipt.token !== "string") {
    fail(`refusing: ${OWNERSHIP} is missing or not written by this harness. Run claim first.`);
  }
  if (receipt.instance !== realInstance) fail("refusing: the ownership receipt belongs to another directory");
  if (receipt.state !== "claimed") fail(`refusing: the instance is ${receipt.state}; configure runs once, before the first start`);
  if (receipt.profile !== profile) fail(`refusing: the instance was claimed for ${receipt.profile}, not ${profile}`);
  if (Number(config.port) !== receipt.port) fail(`refusing: config port ${config.port} differs from the claimed port ${receipt.port}`);
  if (lstatSync(configFile).isSymbolicLink() || !insideInstance(realInstance, configFile)) fail("refusing: config.json must be a regular file inside the instance");
  for (const [label, path] of [["stateDir", config.stateDir], ["keyFile", config.keyFile]]) {
    if (!path || !insideInstance(realInstance, path)) fail(`refusing: ${label} does not resolve inside the instance (${path})`);
  }
  if (config.runDir !== receipt.runDir || !/^\/tmp\/iv-/.test(receipt.runDir) || lstatSync(receipt.runDir).isSymbolicLink()) {
    fail("refusing: runDir is not the run directory this claim created");
  }
  if (!Array.isArray(config.projects) || config.projects.length !== 1) fail("refusing: the config has unexpected projects");
  const placeholder = join(instance, "workspace");
  if (config.projects[0].path !== placeholder || !insideInstance(realInstance, placeholder) || readdirSync(placeholder).length) {
    fail("refusing: the placeholder workspace is not an empty directory inside the instance");
  }
  for (const artifact of [join(instance, "project"), join(instance, "teams"), join(instance, "receipts")]) {
    if (existsSync(artifact)) fail(`refusing: ${artifact} already exists`);
  }
  if (Number.isInteger(serverPid) && alive(serverPid)) fail("refusing: the API recorded in server.pid is running");
  if (listeners().length) fail(`refusing: something is listening on ${port}`);

  const receipts = join(instance, "receipts");
  const project = join(instance, "project");
  mkdirSync(receipts, { mode: 0o700 });
  createProject(project, profile);
  if (profile === "goals" && !process.env.VERIFY_HOLD_FIRST_PLAN) writeFileSync(join(receipts, "release-first-plan"), "continue", { mode: 0o600 });
  const next = profile === "teams"
    ? {
      ...config,
      enableDemo: true,
      agents: { demo: { command: process.execPath, args: [join(FIXTURES, "team-agent.mjs"), "success", receipts] } },
      teams: { workspaceDir: join(instance, "teams"), publishHeads: false },
    }
    : {
      ...config,
      agents: {
        claude: { command: process.execPath, args: [join(FIXTURES, "goal-agent.mjs"), "cycles", receipts, "claude"] },
        codex: { command: process.execPath, args: [join(FIXTURES, "goal-agent.mjs"), "cycles", receipts, "codex"] },
      },
      teams: { workspaceDir: join(instance, "teams"), publishHeads: false, lineup: TEAM_LINEUP },
    };
  next.projects = [{
    id: "verify-team",
    name: "Verification project",
    path: project,
    team: { checks: [{ command: process.execPath, args: ["check.mjs"] }] },
  }];
  writeFileSync(configFile, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });

  const written = JSON.parse(readFileSync(configFile, "utf8"));
  const agentNames = Object.keys(written.agents ?? {});
  if (!agentNames.length) fail("refusing: no fixture agents were written");
  for (const name of agentNames) {
    const agent = written.agents[name];
    if (agent.command !== process.execPath || !String(agent.args?.[0] ?? "").startsWith(FIXTURES + sep)) {
      fail(`refusing: agent ${name} is not a fixture under tests/fixtures`);
    }
  }
  const updated = { ...receipt, state: "configured", configuredAt: new Date().toISOString() };
  writeFileSync(join(instance, OWNERSHIP), JSON.stringify(updated, null, 2) + "\n", { mode: 0o600 });
  console.log(`configured ${profile}: agents ${agentNames.join(", ")} are fixtures; project and team workspace inside DIR`);
}

async function cleanup() {
  mkdirSync(evidence, { recursive: true });
  const log = [];
  const note = (line) => {
    log.push(line);
    console.log(line);
  };
  const apiEntry = processNow(serverPid);
  const apiUp = isThisInstance(apiEntry);
  const known = new Map(instanceProcesses().map((entry) => [entry.pid, entry]));
  if (apiUp) {
    const sessions = await api("/api/sessions").catch(() => ({ json: null }));
    for (const session of sessions.json?.sessions ?? []) {
      if (!["running", "starting"].includes(session.status)) continue;
      const stop = await api(`/api/sessions/${session.id}/stop`, { method: "POST", body: { requestId: randomUUID() } })
        .catch((error) => ({ status: redact(error.message) }));
      note(`stop session ${session.id.slice(0, 8)} (${session.provider}): HTTP ${stop.status}${stop.status === 409 ? " (another device holds control; the worker is stopped by signal below)" : ""}`);
    }
    const goalRuns = (await api("/api/goals").catch(() => ({ json: null }))).json?.goals ?? [];
    const activeGoals = goalRuns.filter((goal) => !GOAL_TERMINAL.includes(goal.status));
    if (!activeGoals.length) note("active goals: none");
    for (const goal of activeGoals) {
      const cancel = await api(`/api/goals/${goal.id}/cancel`, { method: "POST", body: { requestId: randomUUID(), revision: goal.revision } })
        .catch((error) => ({ status: redact(error.message) }));
      note(`cancel goal ${goal.id.slice(0, 8)} (${goal.status}): HTTP ${cancel.status}`);
    }
    const teamRuns = (await api("/api/teams").catch(() => ({ json: null }))).json?.teams ?? [];
    const activeTeams = teamRuns.filter((run) => !TEAM_TERMINAL.includes(run.status) && !run.goal);
    if (!activeTeams.length) note("active team runs: none");
    for (const run of activeTeams) {
      const cancel = await api(`/api/teams/${run.id}/cancel`, { method: "POST", body: { requestId: randomUUID(), revision: run.revision } })
        .catch((error) => ({ status: redact(error.message) }));
      note(`cancel team ${run.id.slice(0, 8)} (${run.status}): HTTP ${cancel.status}`);
    }
  }
  for (const entry of instanceProcesses()) if (!known.has(entry.pid)) known.set(entry.pid, entry);
  await stopAll([...known.values()], note);
  if (apiUp) {
    signalIfUnchanged(apiEntry, "SIGTERM");
    const apiLeft = await waitForExit([apiEntry], 10000);
    if (apiLeft.length && signalIfUnchanged(apiEntry, "SIGKILL")) note(`API ${serverPid} still running after SIGTERM; sent SIGKILL`);
    note(`API ${serverPid} stopped`);
    await stopAll(instanceProcesses(), note);
  } else {
    note(`no API process for this instance (pid file: ${Number.isInteger(serverPid) ? serverPid : "missing"})`);
  }
  if (runDir && /^\/tmp\/iv-/.test(runDir) && existsSync(runDir)) {
    rmSync(runDir, { recursive: true, force: true });
    note(`removed run directory ${runDir}`);
  }
  rmSync(instance, { recursive: true, force: true });
  note(`removed instance directory ${instance}`);
  appendFileSync(join(evidence, "cleanup.log"), `${new Date().toISOString()}\n${log.join("\n")}\n`);
  note(`evidence kept: ${evidence}`);
}

if (command === "doctor") await doctor();
else if (command === "claim") claim();
else if (command === "configure") configure();
else await cleanup();
