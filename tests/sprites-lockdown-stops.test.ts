import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { LockdownStops } from "../packages/host/src/sprites/lockdown-stops.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sprite-stops-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => new LockdownStops(dir, Buffer.alloc(32, 7));
  const restart = async (stop: (name: string) => Promise<void>) => {
    const host = open();
    try {
      host.start(stop);
      await setImmediate();
    } finally { host.close(); }
  };
  return { dir, open, restart };
}

async function simulate(t: TestContext, seed: number, acknowledgeFailure = false) {
  t.diagnostic(`Sprite lockdown stop seed ${seed}`);
  const { open, restart } = fixture(t);
  const worker = open();
  const names = ["sim-m-" + "a".repeat(32), "sim-m-" + "b".repeat(32)];
  const pending = new Set<string>();
  const verify = () => {
    const fresh = open();
    for (const name of names) assert.equal(fresh.pending(name), pending.has(name), "pending until confirmed");
  };
  let rng = seed;
  const pick = (count: number) => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return Math.floor(rng / 2 ** 32 * count);
  };
  const faults = ["reject", "lost reply", "new request", "success"];
  while (faults.length) {
    const target = names[pick(names.length)];
    const fault = faults.splice(pick(faults.length), 1)[0];
    worker.request(target);
    pending.add(target);
    verify();
    const expected = [...pending].sort();
    const attempts: string[] = [];
    await restart(async name => {
      attempts.push(name);
      if (name === target && fault === "reject") throw new Error("Stop failed");
      if (name === target && fault === "lost reply") {
        if (acknowledgeFailure) return;
        throw new Error("Stop reply lost");
      }
      if (name === target && fault === "new request") worker.request(name);
    });
    assert.deepEqual(attempts.sort(), expected);
    pending.clear();
    if (fault !== "success") pending.add(target);
    verify();
  }
  await restart(async () => {});
  pending.clear();
  verify();
}

test("a worker's stop request survives failed or lost replies, host restart and an earlier stop in progress", async t => {
  await simulate(t, 596);
  await assert.rejects(simulate(t, 596, true), /pending until confirmed/);
});

test("an unreadable notice keeps its member blocked without sending a stop or delaying another member", async t => {
  const { dir, open, restart } = fixture(t);
  const worker = open();
  const name = "sim-m-" + "c".repeat(32), other = "sim-m-" + "d".repeat(32);
  assert.throws(() => worker.request(name.replace("-m-", "-g-")));
  worker.request(name);
  const folder = join(dir, "sprite-lockdown-stops");
  const file = join(folder, readdirSync(folder)[0]);
  assert.ok(!readFileSync(file, "utf8").includes(name));
  writeFileSync(file, "unreadable");
  worker.request(other);
  const stopped: string[] = [];
  await restart(async id => { stopped.push(id); });
  assert.deepEqual(stopped, [other]);
  assert.equal(worker.pending(name), true);
  assert.equal(worker.pending(other), false);
});
