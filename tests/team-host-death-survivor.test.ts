import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { CENSUS_WRAPPER } from "../packages/host/src/process-census.js";
import { DEFAULT_TEAM_RETENTION } from "../packages/host/src/team-types.js";
import { unseal } from "../packages/host/src/vault.js";
import { waitFor } from "./helpers.js";
import { fixture } from "./team-fixture.js";

const SELF = userInfo().username;
const CENSUS_FILE = fileURLToPath(new URL("../packages/host/src/process-census.ts", import.meta.url));
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const inSuite = process.env.INFINITE_SUDO_SUITE === "1";
const notInSuite = !inSuite && "the test needs the private process table and sudo of the --team-check-stop suite";
const CHECK = [
  "const { appendFileSync, existsSync } = require('node:fs');",
  "const [log, release] = process.argv.slice(2);",
  "const note = word => appendFileSync(log, `${Date.now()} ${word} ${process.pid}\\n`);",
  "note('start');",
  "process.on('SIGTERM', () => note('term'));",
  "setInterval(() => { if (existsSync(release)) { note('end'); process.exit(0); } }, 50);",
  "setTimeout(() => process.exit(3), 300000);",
].join("\n");

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function noted(log: string, word: string) {
  const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  return lines.map(line => line.split(" ")).filter(([, text]) => text === word).map(([, , pid]) => Number(pid));
}

test("a command that ignores SIGTERM and outlives a host killed between the stop's SIGTERM and SIGKILL still holds its run's directories, by the operation record the dead host left, against the owner's delete and retention while it runs", {
  timeout: 240_000, skip: notInSuite,
}, async t => {
  execFileSync("sudo", ["-n", "-u", SELF, "--", process.execPath, "-e", ""], { stdio: "ignore", timeout: 10_000 });
  const dir = mkdtempSync("/tmp/team-survivor-");
  chmodSync(dir, 0o777);
  const script = join(dir, "check.cjs"), log = join(dir, "check.log"), release = join(dir, "release");
  writeFileSync(script, CHECK);
  const launcher = join(dir, "team-run");
  writeFileSync(launcher, [
    "#!/bin/sh",
    `export PATH=${quote(process.env.PATH ?? "/usr/bin:/bin")} HOME=${quote(homedir())} GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0`,
    "exec \"$@\"",
    "",
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(dir, CENSUS_WRAPPER), `#!/bin/sh\nexec ${[process.execPath, "--import", import.meta.resolve("tsx"), CENSUS_FILE].map(quote).join(" ")}\n`, { mode: 0o755 });
  const commandPrefix = { command: "sudo", args: ["-n", "-u", SELF, "--", launcher] };
  const f = await fixture("lifecycle", undefined, { teams: { checkMinutes: 5, commandPrefix, retention: { ...DEFAULT_TEAM_RETENTION, cancelledMinutes: 0 } } });
  try {
    f.host.config.projects[0]!.team!.checks = [{ command: process.execPath, args: [script, log, release] }];
    await f.host.stopApi();
    writeFileSync(join(f.host.root, "config.json"), JSON.stringify(f.host.config));
    await f.host.start();
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const id = created.body.id as string;
    await waitFor(async () => noted(log, "start"), pids => pids.length > 0, 60_000);
    const [survivor] = noted(log, "start");
    const running = await f.get(id);
    const cancelled = await f.host.fetchApi(`/teams/${id}/cancel`, "owner", { requestId: randomUUID(), revision: running.revision });
    assert.equal(cancelled.body?.status, "cancelled", JSON.stringify(cancelled.body));
    await waitFor(async () => noted(log, "term"), pids => pids.includes(survivor!), 20_000);
    await f.host.stopApi();
    assert.equal(alive(survivor!), true, "the command outlived the host's SIGKILL, which fell before the stop's own");
    const runDirectory = dirname(running.workspace);
    const file = join(f.host.config.stateDir, "teams", `${id}.sealed`);
    const onDisk = () => unseal<{ run: { status: string }; pending?: { kind: string; failure?: unknown; witness?: unknown }; leftover?: unknown }>(readFileSync(f.host.config.keyFile), `team:${id}`, readFileSync(file, "utf8"));
    const dead = onDisk();
    t.diagnostic(`after the host death: ${JSON.stringify({ status: dead.run.status, pending: dead.pending && { kind: dead.pending.kind, failure: dead.pending.failure, witness: Boolean(dead.pending.witness) }, leftover: dead.leftover })}`);
    await f.host.start();
    const restarted = onDisk();
    t.diagnostic(`after the restart: ${JSON.stringify({ status: restarted.run.status, pending: restarted.pending && { kind: restarted.pending.kind, failure: restarted.pending.failure }, leftover: restarted.leftover })}`);
    const held = await waitFor(() => f.get(id), run => run.pendingOperation?.processes === "running", 30_000);
    assert.equal(held.status, "cancelled");
    assert.equal(held.leftoverProcesses, undefined, "the restarted host holds the run by its operation record, which it kept, not by a leftover record");
    assert.ok(held.events.some(event => /The host still sees \d+ process\(es\) that match its record of the interrupted check operation\./.test(event.text)), "the view says the record still matches processes");
    await delay(3_000);
    assert.equal(existsSync(runDirectory), true, "retention keeps the directories while the survivor runs");
    assert.equal((await f.get(id)).workspaceRemovedAt, undefined);
    const refused = await f.host.fetchApi(`/teams/${id}`, "owner", undefined, {}, "DELETE");
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body?.code, "team-operation-running", JSON.stringify(refused.body));
    assert.equal(existsSync(runDirectory), true, "the refused delete leaves the directories");
    assert.equal(alive(survivor!), true);
    writeFileSync(release, "done");
    await waitFor(async () => noted(log, "end"), pids => pids.includes(survivor!), 10_000);
    let last: { status: number; body?: unknown } | undefined;
    await waitFor(async () => {
      if (existsSync(runDirectory)) last = await f.host.fetchApi(`/teams/${id}`, "owner", undefined, {}, "DELETE");
      return existsSync(runDirectory);
    }, present => !present, 60_000).catch(() => {});
    const final = await f.get(id).catch(() => undefined);
    t.diagnostic(`the final view: ${JSON.stringify({ pending: final?.pendingOperation, events: final?.events.slice(-3).map(event => event.text) })}`);
    t.diagnostic(`survivor alive: ${alive(survivor!)}; tail of the table: ${execFileSync("ps", ["-eo", "pid,user,stat,args"], { encoding: "utf8" }).split("\n").slice(0, 40).join(" | ")}`);
    assert.equal(existsSync(runDirectory), false, `the directories are removed once the survivor ended: ${JSON.stringify(last)}`);
  } finally {
    writeFileSync(release, "done");
    for (const pid of noted(log, "start")) if (alive(pid)) process.kill(pid, "SIGKILL");
    await f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
