import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Manager } from "../packages/host/src/manager.js";
import { CENSUS_WRAPPER, newWitness, processStart, readProcessTable, type HostProcesses } from "../packages/host/src/process-census.js";
import { ANCHOR_RETRIES, ANCHOR_RETRY_MS, ANCHOR_SETTLE_MS } from "../packages/host/src/team-command-fence.js";
import { DEFAULT_TEAM_RETENTION } from "../packages/host/src/team-types.js";
import { COMMAND_STOP_UNCONFIRMED_REASON } from "../packages/host/src/team-workspace.js";
import { TeamService, type Stored } from "../packages/host/src/teams.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { fixture } from "./team-fixture.js";

const CENSUS_FILE = fileURLToPath(new URL("../packages/host/src/process-census.ts", import.meta.url));
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const notInSuite = process.env.INFINITE_SUDO_SUITE !== "1" && "the test needs the private process table of the --team-check-stop suite";
const CHECK = [
  "const { appendFileSync, existsSync } = require('node:fs');",
  "const { spawn } = require('node:child_process');",
  "const [log, release, role] = process.argv.slice(2);",
  "const note = word => appendFileSync(log, `${word} ${process.pid}\\n`);",
  "process.on('SIGTERM', () => note('term'));",
  "if (role === 'survivor') process.chdir(require('node:path').dirname(log));",
  "note(role === 'survivor' ? 'survivor' : 'start');",
  "if (role !== 'survivor') spawn(process.execPath, [__filename, log, release, 'survivor'], { detached: true, stdio: ['ignore', role === 'hold-output' ? 'inherit' : 'ignore', 'ignore'] }).unref();",
  "setInterval(() => { if (existsSync(release)) { note('end'); process.exit(0); } }, 50);",
  "setTimeout(() => process.exit(3), 300000);",
].join("\n");

function noted(log: string, word: string) {
  const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return lines.map(line => line.split(" ")).filter(([text]) => text === word).map(([, pid]) => Number(pid));
}

function sudoPrefix(dir: string, script: string, workspaceDir: string, attempts: string) {
  const launcher = join(dir, "team-run");
  const asCommandUser = 'sudo -n -u nobody -- "$@"';
  writeFileSync(launcher, [
    "#!/bin/sh",
    "set -eu",
    `export PATH=${quote(process.env.PATH ?? "/usr/bin:/bin")} HOME=${quote(homedir())} GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0`,
    'if [ "$1" = /usr/bin/python3 ]; then',
    `  status=0; ${asCommandUser} || status=$?`,
    `  stat -c '%a' . >> ${quote(attempts)}`,
    '  exit "$status"',
    "fi",
    'for arg in "$@"; do',
    `  if [ "$arg" = ${quote(script)} ]; then`,
    `    test ../../.. -ef ${quote(workspaceDir)}`,
    "    chmod o+x . .. ../..",
    `    exec ${asCommandUser}`,
    "  fi",
    "done",
    'exec "$@"',
    "",
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(dir, CENSUS_WRAPPER), `#!/bin/sh\nexec ${[process.execPath, "--import", import.meta.resolve("tsx"), CENSUS_FILE].map(quote).join(" ")}\n`, { mode: 0o755 });
  return { command: "sudo", args: ["-n", "-u", userInfo().username, "--", launcher] };
}

for (const prefixed of [true, false]) test(prefixed
  ? "a restarted host refuses a world-writable run, then ends the sudo account's detached survivor in the 02770 run directory"
  : "a restarted host ends the unprefixed survivor and leaves a reused PID alone until its owner releases the directory", {
  timeout: 240_000, skip: notInSuite,
}, async () => {
  const dir = mkdtempSync("/tmp/team-survivor-");
  const script = join(dir, "check.cjs"), log = join(dir, "check.log"), release = join(dir, "release"), attempts = join(dir, "attempts");
  let f: Awaited<ReturnType<typeof fixture>> | undefined, unrelated: ChildProcess | undefined;
  let unrelatedExit: Promise<unknown[]> | undefined;
  try {
    chmodSync(dir, 0o755);
    writeFileSync(script, CHECK);
    chmodSync(script, 0o644);
    writeFileSync(log, "");
    chmodSync(log, 0o666);
    const workspaceDir = join(dir, "teams");
    mkdirSync(workspaceDir);
    chmodSync(workspaceDir, 0o755);
    const commandPrefix = prefixed ? sudoPrefix(dir, script, workspaceDir, attempts) : undefined;
    f = await fixture("lifecycle", undefined, { teams: { workspaceDir, checkMinutes: 5, commandPrefix, retention: { ...DEFAULT_TEAM_RETENTION, cancelledMinutes: prefixed ? 0 : 600 } } });
    f.host.config.projects[0]!.team!.checks = [{ command: process.execPath, args: [script, log, release, prefixed ? "detach" : "hold-output"] }];
    await f.host.stopApi();
    writeFileSync(join(f.host.root, "config.json"), JSON.stringify(f.host.config));
    await f.host.start();
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const id = created.body.id as string;
    const [survivor] = await waitFor(async () => noted(log, "survivor"), pids => pids.length > 0, 60_000);
    const [checker] = noted(log, "start");
    assert.ok(checker && survivor && checker !== survivor);
    const start = await processStart(survivor);
    assert.ok(start);
    if (prefixed) assert.throws(() => process.kill(survivor, 0), { code: "EPERM" });
    const file = join(f.host.config.stateDir, "teams", `${id}.sealed`), key = readFileSync(f.host.config.keyFile), scope = `team:${id}`;
    const onDisk = () => unseal<Stored>(key, scope, readFileSync(file, "utf8"));
    await waitFor(async () => onDisk().pending, pending => Boolean(pending && !pending.recording &&
      pending.witness?.processes.some(row => row.pid === survivor && row.start === start)), 45_000);
    const running = await f.get(id), runDirectory = dirname(running.workspace);
    const cancelled = await f.host.fetchApi(`/teams/${id}/cancel`, "owner", { requestId: randomUUID(), revision: running.revision });
    assert.equal(cancelled.body?.status, "cancelled", JSON.stringify(cancelled.body));
    if (prefixed) await waitFor(async () => noted(log, "term"), pids => pids.includes(checker), 3_000);
    await f.host.stopApi();
    assert.equal(await processStart(survivor), start, "the detached command outlived the SIGKILL of the host");
    const stored = onDisk();
    assert.equal(stored.run.status, "cancelled");
    assert.equal(stored.pending?.kind, "check");
    assert.equal(stored.pending?.prefixed, prefixed);
    assert.ok(stored.pending?.witness);
    assert.equal(stored.leftover, undefined);
    if (prefixed) assert.notEqual(stored.census?.pendingId, stored.pending.id, "the host died before it checked the stopped command");
    else {
      stored.census = { pendingId: stored.pending.id, state: "running", recorded: 1, at: new Date().toISOString() };
      unrelated = spawn(process.execPath, ["-e", "process.stdin.resume()"], { cwd: runDirectory, detached: true, stdio: ["pipe", "ignore", "ignore"] });
      await once(unrelated, "spawn");
      unrelatedExit = once(unrelated, "exit");
      const pid = unrelated.pid!;
      const actual = await processStart(pid);
      assert.ok(actual);
      stored.pending.witness.processes.push({ pid, start: String(BigInt(actual) - 1n) });
      stored.pending.witness.groups.push(pid);
      stored.pending.witness.sessions.push(pid);
    }
    writeSealed(file, key, scope, stored);
    const mode = statSync(runDirectory).mode & 0o7777;
    if (prefixed) {
      assert.equal(mode & 0o022, 0o020);
      chmodSync(runDirectory, mode | 0o002);
    }
    await f.host.start();
    if (prefixed) {
      await waitFor(async () => existsSync(attempts) && readFileSync(attempts, "utf8").split("\n").includes((mode | 0o002).toString(8)), Boolean, 30_000);
      assert.equal(await processStart(survivor), start, "the prefix refused to signal from the world-writable run");
      chmodSync(runDirectory, mode);
      assert.equal(statSync(runDirectory).mode & 0o022, 0o020);
    }
    await waitFor(() => processStart(survivor), current => current !== start, 45_000);
    assert.deepEqual(noted(log, "end"), [], "the survivor received no release");
    if (unrelated) {
      assert.equal(unrelated.exitCode, null);
      assert.equal(unrelated.signalCode, null);
      const refused = await f.host.fetchApi(`/teams/${id}`, "owner", undefined, {}, "DELETE");
      assert.equal(refused.status, 409);
      assert.equal(refused.body?.code, "team-operation-running", JSON.stringify(refused.body));
      assert.equal(existsSync(runDirectory), true);
      unrelated.stdin!.end();
      assert.deepEqual(await unrelatedExit, [0, null], "the process at the reused PID exited normally");
      const removed = await f.host.fetchApi(`/teams/${id}`, "owner", undefined, {}, "DELETE");
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(removed.body.pendingOperation?.processes, "ended");
    }
    await waitFor(async () => existsSync(runDirectory), present => !present, 60_000);
    await waitFor(async () => existsSync(file), present => !present, 30_000);
  } finally {
    try {
      unrelated?.stdin?.end();
      writeFileSync(release, "done");
      await f?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

for (const olderClockOffset of [0, 60_000]) test(`a stale owner census cannot restore a running hold after recovery when its timestamp is ${olderClockOffset ? "later" : "equal"}`, {
  skip: notInSuite, timeout: 15_000,
}, async t => {
  const f = schedulerFixture();
  f.run.status = "cancelled";
  f.run.members.forEach(member => { member.status = "stopped"; });
  const id = f.run.id, witness = newWitness();
  witness.processes.push({ pid: 101, start: "123" });
  f.writeTeam({ pending: { id: randomUUID(), revision: f.run.revision, kind: "check", witness } });
  f.config.teams!.commandPrefix = { command: "/bin/false", args: [] };
  f.config.teams!.retention = { ...DEFAULT_TEAM_RETENTION, cancelledMinutes: 0 };
  const restoredAt = Date.now(), due = restoredAt + ANCHOR_SETTLE_MS;
  const finalAttempt = due + (ANCHOR_RETRIES - 1) * ANCHOR_RETRY_MS;
  let now = restoredAt, holdOwner = false, censusFails = false, tableFails = false;
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { started = resolve; });
  const processes: HostProcesses = {
    table: async () => {
      if (tableFails) throw new Error("process table temporarily unavailable");
      return { boot: witness.boot, rows: [] };
    },
    start: async () => undefined,
    census: async () => {
      const wasRunning = holdOwner || now < due;
      if (holdOwner) {
        holdOwner = false;
        started();
        await held;
      }
      if (wasRunning) return { ok: true, findings: [{ pid: 101, reason: "recorded-process" }] };
      if (censusFails) throw new Error("census temporarily unavailable");
      return { ok: true, findings: [] };
    },
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, start) => start(), undefined, undefined, { processes, now: () => now });
  const state = () => teams.get(id).pendingOperation?.processes;
  const tick = async (at: number) => { now = at; t.mock.timers.tick(500); await teams.idle(); };
  try {
    teams.start();
    await teams.idle();
    assert.equal(state(), undefined);
    await tick(due - 1);
    assert.equal(state(), undefined, "retention waits for the prefixed stop to settle");
    assert.ok(existsSync(f.run.workspace));
    f.config.teams!.retention!.cancelledMinutes = 600;
    now = finalAttempt + olderClockOffset;
    holdOwner = true;
    const owner = teams.processesEnded(id, { requestId: randomUUID() }).then(view => view.pendingOperation?.processes, (error: Error) => error.message);
    await requested;
    censusFails = true;
    await tick(due);
    assert.equal(state(), "unknown");
    censusFails = false;
    tableFails = true;
    for (let attempt = 1; attempt < ANCHOR_RETRIES - 1; attempt++) {
      await tick(due + attempt * ANCHOR_RETRY_MS);
      assert.equal(state(), "unknown", "a failed process-table read preserves the hold");
    }
    tableFails = false;
    await tick(finalAttempt - 1);
    assert.equal(state(), "unknown", "the injected clock controls the retry");
    await tick(finalAttempt);
    assert.equal(state(), "ended");
    release();
    assert.equal(await owner, "ended");
    assert.equal(state(), "ended");
    assert.equal(f.readRecord<Stored>("team", id).census?.state, "ended");
    assert.ok(!teams.get(id).events.some(event => /still sees .*interrupted check operation/.test(event.text)));
  } finally {
    release();
    await teams.close();
    f.close();
  }
});

test("a restart after an early Resume on a prefixed command-stop-unconfirmed failure refreshes resumable through the eighth retry without signaling", {
  skip: notInSuite, timeout: 15_000,
}, async t => {
  const f = schedulerFixture();
  f.run.status = "planning";
  delete f.run.reason;
  f.run.members.forEach(member => { member.status = "stopped"; });
  f.config.teams!.commandPrefix = { command: "/bin/false", args: [] };
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const start = await waitFor(() => processStart(child.pid!), Boolean, 5_000);
  const id = f.run.id, pendingId = randomUUID(), failedAt = Date.now() - 2_000, witness = newWitness();
  witness.processes.push({ pid: child.pid!, start: start! });
  f.writeTeam({
    pending: {
      id: pendingId, revision: f.run.revision, kind: "check", prefixed: true, witness,
      failure: { code: "command-stop-unconfirmed", reason: COMMAND_STOP_UNCONFIRMED_REASON, at: new Date(failedAt).toISOString() },
    },
    census: { pendingId, at: new Date(failedAt + 1_000).toISOString(), state: "running", recorded: 1 },
  });
  let now = failedAt + 2_000, running = true;
  const processes: HostProcesses = {
    table: readProcessTable,
    start: processStart,
    census: async () => running ? { ok: true, findings: [{ pid: child.pid!, reason: "recorded-process" }] } : { ok: true, findings: [] },
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, startRun) => startRun(), undefined, undefined, { processes, now: () => now });
  const tick = async (at: number) => { now = at; t.mock.timers.tick(500); await teams.idle(); };
  try {
    teams.start();
    await teams.idle();
    assert.equal(teams.get(id).reason, COMMAND_STOP_UNCONFIRMED_REASON);
    assert.equal(teams.get(id).resumable, false);
    for (let retry = 0; retry < ANCHOR_RETRIES; retry++) {
      await tick(failedAt + ANCHOR_SETTLE_MS + retry * ANCHOR_RETRY_MS);
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      assert.equal(teams.get(id).resumable, false);
    }
    running = false;
    await tick(failedAt + ANCHOR_SETTLE_MS + ANCHOR_RETRIES * ANCHOR_RETRY_MS);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.equal(teams.get(id).pendingOperation?.processes, "ended");
    assert.equal(teams.get(id).resumable, true);
  } finally {
    child.kill("SIGKILL");
    await teams.close();
    f.close();
  }
});

test("removing an optional commandPrefix before restart retains the anchor settle window and marks the unprefixed census unknown", {
  skip: notInSuite, timeout: 15_000,
}, async t => {
  const f = schedulerFixture();
  f.run.status = "cancelled";
  f.run.members.forEach(member => { member.status = "stopped"; });
  delete f.config.teams!.commandPrefix;
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const start = await waitFor(() => processStart(child.pid!), Boolean, 5_000);
  const id = f.run.id, witness = newWitness();
  witness.processes.push({ pid: child.pid!, start: start! });
  f.writeTeam({ pending: { id: randomUUID(), revision: f.run.revision, kind: "check", prefixed: true, witness } });
  const restoredAt = Date.now(), due = restoredAt + ANCHOR_SETTLE_MS;
  let now = restoredAt, unprefixedCensusCalls = 0;
  const processes: HostProcesses = {
    table: readProcessTable,
    start: processStart,
    census: async () => { unprefixedCensusCalls++; return { ok: true, findings: [] }; },
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, startRun) => startRun(), undefined, undefined, { processes, now: () => now });
  const tick = async (at: number) => { now = at; t.mock.timers.tick(500); await teams.idle(); };
  try {
    teams.start();
    await teams.idle();
    await tick(due - 1);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const exited = once(child, "exit");
    await tick(due);
    await exited;
    assert.equal(child.signalCode, "SIGKILL");
    assert.equal(unprefixedCensusCalls, 0);
    assert.equal(teams.get(id).pendingOperation?.processes, "unknown");
    const stated = await teams.processesEnded(id, { requestId: randomUUID() });
    assert.equal(stated.pendingOperation?.processes, "unknown");
    assert.ok(f.readRecord<Stored>("team", id).pending?.processesEnded);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await teams.close();
    f.close();
  }
});
