import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { liveWitness, mergeWitness, newWitness, operationCensus, readDarwinBootId, readProcessTable, sameOrUnverifiedBoot } from "../packages/host/src/process-census.js";
import { inspectLeaseState, inspectProcessIdentity } from "../packages/host/src/workspace-pool-leases.js";

const UUID = "01234567-89ab-4def-8123-456789abcdef";

test("Darwin reads the boot session UUID across clock steps and reports a failed or invalid read as unsupported", () => {
  for (const seconds of [1790000000, 1790000060]) {
    const values = new Map([["kern.boottime", `{ sec = ${seconds}, usec = 0 }`], ["kern.bootsessionuuid", ` ${UUID.toUpperCase()}\n`]]);
    assert.equal(readDarwinBootId(key => values.get(key) ?? ""), UUID);
  }
  for (const raw of ["", " \n", "1790000000", UUID.slice(1), UUID.replace("a", "g"), `text ${UUID}`, `${UUID}\nextra`]) {
    assert.equal(readDarwinBootId(() => raw), "unsupported");
  }
  assert.equal(readDarwinBootId(() => { throw new Error("sysctl failed"); }), "unsupported");
});

test("the Darwin census keeps live groups through an upgrade and reports an inconclusive empty legacy recording", { skip: !process.getuid }, async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const group = process.pid + 1;
  const pid = group + 1;
  const directory = "/census-test";
  let pgid = group;
  let cwd = "/";
  t.mock.method(childProcess, "execFileSync", (file: string, args: string[]) => {
    assert.equal(file, "/usr/sbin/sysctl");
    assert.deepEqual(args, ["-n", "kern.bootsessionuuid"]);
    return UUID.toUpperCase() + "\n";
  });
  t.mock.method(childProcess, "execFile", (file: string, _args: string[], _options: unknown, done: (error: null, stdout: string) => void) => {
    if (file === "/bin/ps") done(null, `${pid} 1 ${pgid} ${process.getuid!()} Tue Dec 01 10:00:00 2026 worker\n`);
    else {
      assert.equal(file, "/usr/sbin/lsof");
      done(null, `p${pid}\nfcwd\nn${cwd}\n`);
    }
  });
  syncBuiltinESMExports();
  const current = newWitness();
  assert.equal(current.boot, UUID);
  const legacy = { ...current, boot: "1790000000", groups: [group] };
  const table = await readProcessTable();
  assert.deepEqual(liveWitness(legacy, table), { witness: { ...current, groups: [group] }, count: 1 });
  for (const merged of [mergeWitness(legacy, current), mergeWitness(current, legacy)]) {
    assert.deepEqual(merged, { ...current, groups: [group] });
  }
  assert.deepEqual(await operationCensus(legacy, directory), { ok: true, findings: [{ pid, reason: "recorded-group" }] });
  const previous = { ...legacy, boot: "fedcba98-7654-4321-8fed-cba987654321" };
  assert.equal(liveWitness(previous, table), undefined);
  assert.deepEqual(await operationCensus(previous, directory), { ok: true, findings: [] });

  pgid = pid;
  cwd = directory;
  assert.deepEqual(await operationCensus(legacy, directory), { ok: true, findings: [{ pid, reason: "working-directory" }] });
  cwd = "/";
  assert.deepEqual(await operationCensus({ ...legacy, groups: [] }, directory), { ok: true, findings: [] });
  assert.equal(sameOrUnverifiedBoot("1790000000", UUID, "darwin"), true);
  assert.equal(sameOrUnverifiedBoot("unsupported", UUID, "darwin"), true);
  assert.equal(sameOrUnverifiedBoot("fedcba98-7654-4321-8fed-cba987654321", UUID, "darwin"), false);
  assert.equal(await inspectProcessIdentity({ pid: process.pid, bootId: "1790000000" }), "alive");
  assert.equal(await inspectProcessIdentity({ pid: process.pid, bootId: "fedcba98-7654-4321-8fed-cba987654321" }), "dead");
  assert.equal(await inspectLeaseState({ id: "l-legacy", pid: process.pid, bootId: "1790000000", expiresAt: Date.now() + 60_000 }, Date.now()), "alive");
  assert.equal(await inspectLeaseState({ id: "l-other", pid: process.pid, bootId: "fedcba98-7654-4321-8fed-cba987654321", expiresAt: Date.now() + 60_000 }, Date.now()), "dead");
});
