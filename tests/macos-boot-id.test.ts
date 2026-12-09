import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { liveWitness, mergeWitness, newWitness, operationCensus, readDarwinBootId, readProcessTable, sameOrUnverifiedBoot } from "../packages/host/src/process-census.js";
import { acquireGcLease, acquireSharedPoolLease, inspectLeaseState, inspectProcessIdentity, readGcLease, releaseGcLease, scanPoolLeases, updateGcLease, type PoolGcLeaseRecord, type PoolLeaseRecord } from "../packages/host/src/workspace-pool-leases.js";

const UUID = "01234567-89ab-4def-8123-456789abcdef";

function mockDarwinBoot(t: TestContext) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(childProcess, "execFileSync", (file: string, args: string[]) => {
    assert.equal(file, "/usr/sbin/sysctl");
    assert.deepEqual(args, ["-n", "kern.bootsessionuuid"]);
    return UUID.toUpperCase() + "\n";
  });
}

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
  mockDarwinBoot(t);
  const group = process.pid + 1;
  const pid = group + 1;
  const directory = "/census-test";
  let pgid = group;
  let cwd = "/";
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

test("Darwin writes pool and GC leases that numeric-boot readers keep and UUID readers can expire", { skip: !process.getuid }, async t => {
  mockDarwinBoot(t);
  const start = "Tue Dec 01 10:00:00 2026";
  t.mock.method(childProcess, "execFile", (file: string, args: string[], _options: unknown, done: (error: null, stdout: string) => void) => {
    assert.equal(file, "/bin/ps");
    assert.deepEqual(args, ["-p", String(process.pid), "-o", "lstart="]);
    done(null, start);
  });
  syncBuiltinESMExports();
  const root = await mkdtemp(join(tmpdir(), "pool-boot-test-"));
  let now = Date.now();
  const clock = () => now;
  const gcId = "gc-boot-test";
  const gcPath = join(root, "gc.lease");
  const assertLegacyCompatible = async (path: string) => {
    const raw: PoolGcLeaseRecord | PoolLeaseRecord = JSON.parse(await readFile(path, "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.pid, process.pid);
    assert.equal(raw.processStart, start);
    assert.ok(raw.bootId === undefined || raw.bootId === "1790000000", "the numeric-boot reader accepts the live owner");
    assert.equal(raw.bootSessionId, UUID);
  };
  const lease = await acquireSharedPoolLease(root, "write", { now: clock, leaseTtlMs: 4000 });
  try {
    await assertLegacyCompatible(lease.path);
    now += 1000;
    await lease.refresh();
    await assertLegacyCompatible(lease.path);
    const gc = await acquireGcLease(root, gcId, 4000, clock);
    assert.equal(gc.acquired, true);
    await assertLegacyCompatible(gcPath);
    assert.equal(await updateGcLease(root, gcId, gc.startedAt, "sweep", 4000, clock), true);
    await assertLegacyCompatible(gcPath);

    const pool = JSON.parse(await readFile(lease.path, "utf8")) as PoolLeaseRecord;
    const sweep = (await readGcLease(root)).record;
    assert.ok(sweep);
    for (const [bootSessionId, live] of [[undefined, true], [UUID, true], ["fedcba98-7654-4321-8fed-cba987654321", false]] as const) {
      const boot = { bootId: "1790000000", bootSessionId };
      await writeFile(lease.path, JSON.stringify({ ...pool, ...boot }));
      await writeFile(gcPath, JSON.stringify({ ...sweep, ...boot }));
      const scanned = await scanPoolLeases(root, now, { cleanupExpired: false });
      assert.equal(scanned.active, live ? 1 : 0);
      const parsed = (await readGcLease(root)).record;
      assert.ok(parsed);
      assert.equal(await inspectLeaseState(parsed, now), live ? "alive" : "dead");
    }
  } finally {
    await lease.release();
    await releaseGcLease(root, gcId);
    await rm(root, { recursive: true, force: true });
  }
});
