import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { launchId, SpriteLaunchStore, type LaunchOperation, type LaunchOwner } from "../packages/host/src/sprites/launch-store.js";
import type { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import { writeSealed } from "../packages/host/src/vault.js";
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
  pending.push({ phase: "reserved", before: true }, { phase: "forked", before: true }, { phase: "started", before: true });
  const members = new Map<string, { name: string; phase: string; end: string }>();
  const abandoned = new Set<string>();
  let host = f.host;
  const interrupted = host.gate.reserve({ kind: "golden", key: "interrupted" });
  assert.ok(interrupted.admitted);
  await host.api.createSprite({ name: interrupted.record.name, labels: [host.ownerLabel], autoIdle: false });
  abandoned.add(interrupted.record.name);
  const unbound = host.gate.reserve(request(source, "unbound").owner);
  assert.ok(unbound.admitted);
  abandoned.add(unbound.record.name);
  const verify = (recovered: boolean) => {
    assert.equal(host.launches.recovered, recovered, "recovery-barrier");
    const forks = f.calls.filter(call => call.url.endsWith("/fork")).map(call => (call.body as { new_sprite_name: string }).new_sprite_name);
    assert.equal(new Set(forks).size, forks.length, "one-fork");
    const ledger = f.reopen().ledger;
    const owners = forks.map(name => JSON.stringify(ledger.get(name)?.owner));
    assert.equal(new Set(owners).size, owners.length, "one-fork");
    for (const name of abandoned) assert.equal(ledger.get(name)?.state, recovered ? "retiring" : "creating", "durable-phase");
    assert.equal(disk.all().length, members.size, "durable-phase");
    for (const op of disk.all()) {
      const member = members.get(op.owner.memberId);
      assert.equal(op.name, member?.name, "durable-phase");
      assert.equal(op.phase, recovered ? member?.end : member?.phase, "durable-phase");
      const record = ledger.get(op.name);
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
    if (before && phase === "reserved") abandoned.add(name);
    else members.set(input.owner.memberId, {
      name, end: failed ? "failed" : "started", phase: before ? phases[phases.indexOf(phase) - 1] : phase,
    });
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
  class Restore extends SpriteLaunchStore {
    override recoverable(ledger: SpriteLedger) {
      return super.recoverable(ledger).filter(op => mutation !== "recovery-barrier" || op.phase !== "reserved");
    }
    override get(owner: LaunchOwner) {
      return mutation === "one-fork" ? undefined : super.get(owner);
    }
  }
  const operations = new SpriteLaunches(host, new Restore(f.dir, f.key), {
    openSeed: seed,
    async onReserved(_owner, name) {
      assert.ok(host.launches.active.has(name));
      entered();
      await resume;
    },
  });
  const recovery = operations.recover();
  await Promise.race([paused, recovery.then(() => assert.fail("recovery-barrier skipped a reservation"))]);
  assert.equal(host.launches.recovered, false, "recovery-barrier");
  release();
  await recovery;
  verify(true);
  const count = f.calls.length;
  await new SpriteLaunches(host, new SpriteLaunchStore(f.dir, f.key)).recover();
  verify(true);
  assert.equal(f.calls.length, count);
  await host.gate.refresh();
  const previous = disk.all().find(op => op.phase === "started")!;
  await operations.launch(request(source, previous.owner.memberId));
  verify(true);
  assert.equal(f.calls.filter(call => call.method === "PUT" && call.url.endsWith("/services/member-runner")).length, members.size);
  await new SpriteSweep(f.config, host.ledger, host.api, host.ownerLabel).sweep();
  for (const name of abandoned) {
    assert.equal(f.reopen().ledger.get(name)?.state, "deleted");
    assert.ok(!f.sprites.has(name));
  }
}

test("restarts at every phase and on either side of fork and service acknowledgement preserve one launch", { timeout: 30000 },
  async t => simulate(t, 573));
for (const mutation of ["one-fork", "durable-phase", "recovery-barrier"] as const) {
  test("the seeded launch simulator detects " + mutation, async t => {
    await assert.rejects(simulate(t, 573, mutation), new RegExp(mutation));
  });
}

test("a corrupt seal prevents another fork and recovery retries after the seal is repaired", async t => {
  const f = await fixture(t);
  const input = request(await f.build());
  const launches = new SpriteLaunches(f.host, new SpriteLaunchStore(f.dir, f.key), { openSeed: seed });
  assert.equal((await launches.launch(input)).status, "started");
  const dir = join(f.dir, "sprite-launches");
  const path = join(dir, readdirSync(dir)[0]);
  const original = readFileSync(path);
  writeFileSync(path, "broken");
  const host = f.reopen();
  const next = new SpriteLaunches(host, new SpriteLaunchStore(f.dir, f.key));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  next.start();
  await assert.rejects(next.recover(), /Unreadable/);
  assert.equal(host.launches.recovered, false);
  await assert.rejects(next.launch(input), /Unreadable/);
  writeFileSync(path, original);
  t.mock.timers.tick(10_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.launches.recovered, true);
  next.close();
  t.mock.timers.reset();
  assert.equal(f.calls.filter(call => call.url.endsWith("/fork")).length, 1);
});

test("recovery retires an obsolete sealed spec without running it and bounds a stalled reservation callback", async t => {
  const f = await fixture(t);
  const source = await f.build();
  class Crash extends SpriteLaunchStore {
    override save(op: LaunchOperation) {
      super.save(op);
      if (op.phase === "reserved") throw crash;
    }
  }
  const disk = new Crash(f.dir, f.key);
  const first = request(source);
  const second = request(source, "stalled");
  const launches = new SpriteLaunches(f.host, disk);
  for (const input of [first, second]) await assert.rejects(launches.launch(input), error => error === crash);
  const pending = disk.get(first.owner);
  assert.ok(pending?.phase === "reserved");
  const id = launchId(first.owner);
  const old = { ...pending, spec: { ...pending.spec, env: { NO_PROXY: "sprite.internal" } } };
  writeSealed(join(f.dir, "sprite-launches", id + ".sealed"), f.key, "sprite-launch:" + id, { version: 1, operation: old });
  const count = f.calls.length;
  const resumed: string[] = [];
  const host = f.reopen();
  const next = new SpriteLaunches(host, new SpriteLaunchStore(f.dir, f.key), {
    onReserved(owner) {
      resumed.push(owner.memberId);
      return new Promise<void>(() => {});
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const recovery = next.recover();
  assert.deepEqual(resumed, ["stalled"]);
  assert.equal(host.launches.recovered, false);
  t.mock.timers.tick(30_000);
  await recovery;
  t.mock.timers.reset();
  assert.equal(host.launches.recovered, true);
  assert.equal(host.launches.active.size, 0);
  for (const input of [first, second]) {
    const outcome = await next.launch(input);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.reason, input === first ? /no longer supported/ : /timed out/);
    assert.equal(f.reopen().ledger.get(outcome.name)?.state, "retiring");
  }
  publicOnly(disk.all());
  assert.equal(f.calls.length, count);
});

test("recovery prunes terminal launches only after their deletion and retry windows expire", async t => {
  const f = await fixture(t);
  const source = await f.build();
  const disk = new SpriteLaunchStore(f.dir, f.key);
  const operations = new SpriteLaunches(f.host, disk, { openSeed: seed });
  const inputs = ["old", "recent", "live"].map(member => request(source, member));
  const names: string[] = [];
  for (const input of inputs) {
    const result = await operations.launch(input);
    assert.equal(result.status, "started");
    names.push(result.name);
  }
  await f.api.deleteSprite(names[0]);
  await f.api.deleteSprite(names[1]);
  const day = 24 * 60 * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const restarted = f.reopen();
  const next = new SpriteLaunches(restarted, disk);
  restarted.ledger.markDeleted(names[0]);
  t.mock.timers.tick(39 * day);
  restarted.ledger.markDeleted(names[1]);
  await next.recover();
  assert.equal((await next.launch(inputs[0])).status, "started");
  assert.equal(f.calls.filter(call => call.url.endsWith("/fork")).length, 3);
  t.mock.timers.tick(2 * day);
  await next.recover();
  assert.equal(disk.get(inputs[0].owner), undefined);
  assert.equal(disk.get(inputs[1].owner)?.name, names[1]);
  assert.equal(disk.get(inputs[2].owner)?.name, names[2]);
});
