import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore, type LaunchOperation } from "../packages/host/src/sprites/launch-store.js";
import { fixture, publicOnly, request, seed } from "./sprite-launch-fake.js";

type Invariant = "one-fork" | "durable-phase" | "recovery-barrier";
const phases = ["reserved", "forked", "seeded", "written", "started", "failed"] as const;
const crash = new Error("power loss");

async function simulate(t: TestContext, initial: number, mutation?: Invariant) {
  t.diagnostic("Sprite launch seed " + initial);
  let rng = initial;
  const pick = (count: number) => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return Math.floor(rng / 2 ** 32 * count);
  };
  const f = await fixture(t);
  const source = await f.build();
  const disk = new SpriteLaunchStore(f.dir, f.key);
  const pending = phases.map(phase => ({ phase, before: false }));
  pending.push({ phase: "forked", before: true }, { phase: "started", before: true });
  const members = new Map<string, { name: string; phase: string; end: string }>();
  let host = f.host;
  const verify = (recovered: boolean) => {
    assert.equal(host.launches.recovered, recovered, "recovery-barrier");
    const forks = f.calls.filter(call => call.url.endsWith("/fork")).map(call => (call.body as { new_sprite_name: string }).new_sprite_name);
    assert.equal(new Set(forks).size, forks.length, "one-fork");
    assert.equal(disk.all().length, members.size, "durable-phase");
    for (const op of disk.all()) {
      const member = members.get(op.owner.memberId);
      assert.equal(op.name, member?.name, "durable-phase");
      assert.equal(op.phase, recovered ? member?.end : member?.phase, "durable-phase");
      const record = f.reopen().ledger.get(op.name);
      assert.equal(record?.source, source, "durable-phase");
      if (recovered) {
        assert.equal(record?.state, op.phase === "started" ? "live" : "retiring", "durable-phase");
        assert.equal(forks.filter(name => name === op.name).length, 1, "one-fork");
        assert.equal(f.services.has(op.name), op.phase === "started", "durable-phase");
      }
    }
    assert.equal(host.launches.active.size, 0, "recovery-barrier");
  };

  while (pending.length) {
    const [{ phase, before }] = pending.splice(pick(pending.length), 1);
    const input = request(source, "member-" + pending.length);
    class Crash extends SpriteLaunchStore {
      override save(operation: LaunchOperation) {
        if (operation.phase === phase && before) throw crash;
        if (mutation !== "durable-phase") super.save(operation);
        if (operation.phase === phase) throw crash;
      }
    }
    const failed = phase === "failed";
    const operation = new SpriteLaunches(host, new Crash(f.dir, f.key), { openSeed: seed, startedTimeoutMs: failed ? 0 : 5000 });
    await assert.rejects(operation.launch(input), error => error === crash);
    const name = host.ledger.records().at(-1)!.name;
    members.set(input.owner.memberId, {
      name, end: failed ? "failed" : "started", phase: before ? phases[phases.indexOf(phase) - 1] : phase,
    });
    if (mutation === "one-fork") {
      const fork = f.calls.find(call => call.url.endsWith("/fork"));
      if (fork) f.calls.push(fork);
    }
    if (mutation === "recovery-barrier") host.launches.recovered = true;
    verify(false);
  }
  for (const file of readdirSync(join(f.dir, "sprite-launches"))) {
    publicOnly(readFileSync(join(f.dir, "sprite-launches", file), "utf8"));
  }
  host = f.reopen();
  let release!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const operations = new SpriteLaunches(host, new SpriteLaunchStore(f.dir, f.key), {
    openSeed: seed,
    async onReserved(_owner, name) {
      assert.ok(host.launches.active.has(name));
      entered();
      await resume;
    },
  });
  const recovery = operations.recover();
  await Promise.race([paused, recovery.then(() => assert.fail("recovery skipped a reservation"))]);
  assert.equal(host.launches.recovered, false, "recovery-barrier");
  release();
  await recovery;
  verify(true);
  const count = f.calls.length;
  await new SpriteLaunches(host, new SpriteLaunchStore(f.dir, f.key)).recover();
  verify(true);
  assert.equal(f.calls.length, count);
  assert.equal(f.calls.filter(call => call.method === "PUT" && call.url.endsWith("/services/member-runner")).length, members.size);
}

test("restarts at every phase and on either side of fork and service acknowledgement preserve one launch", { timeout: 30000 },
  async t => simulate(t, 573));
for (const mutation of ["one-fork", "durable-phase", "recovery-barrier"] as const) {
  test("the seeded launch simulator detects " + mutation, async t => {
    await assert.rejects(simulate(t, 573, mutation), new RegExp(mutation));
  });
}

test("an unreadable operation keeps the recovery barrier closed and prevents another fork", async t => {
  const f = await fixture(t);
  const input = request(await f.build());
  const launches = new SpriteLaunches(f.host, new SpriteLaunchStore(f.dir, f.key), { openSeed: seed });
  assert.equal((await launches.launch(input)).status, "started");
  const dir = join(f.dir, "sprite-launches");
  writeFileSync(join(dir, readdirSync(dir)[0]), "broken");
  const host = f.reopen();
  const next = new SpriteLaunches(host, new SpriteLaunchStore(f.dir, f.key));
  await assert.rejects(next.recover(), /Unreadable/);
  assert.equal(host.launches.recovered, false);
  await assert.rejects(next.launch(input), /Unreadable/);
  assert.equal(f.calls.filter(call => call.url.endsWith("/fork")).length, 1);
});
