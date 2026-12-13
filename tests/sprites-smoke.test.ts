import assert from "node:assert/strict";
import test from "node:test";
import { cleanupSmoke, withSmokeLock } from "../packages/host/src/sprites/smoke-state.js";
import { fixture, request } from "./sprite-launch-fake.js";

test("smoke cleanup cannot enter while the same prefix is busy and the lock releases on error", async t => {
  const { dir } = await fixture(t);
  let entered = 0;
  const cleanup = async () => { entered++; };
  await assert.rejects(withSmokeLock(dir, async () => {
    await assert.rejects(withSmokeLock(dir, cleanup), /Cannot lock/);
    assert.equal(entered, 0);
    throw new Error("interrupted");
  }), /interrupted/);
  await withSmokeLock(dir, cleanup);
  assert.equal(entered, 1);
});

test("smoke cleanup keeps a recent unresolved fork and ignores Sprites without both labels", async t => {
  const { config, host, sprites, reopen, calls } = await fixture(t, true);
  const pending = host.ledger.begin(request("source").owner).name;
  const foreign = host.ledger.begin(request("source", "foreign").owner).name;
  host.ledger.retire(pending, new Date().toISOString());
  sprites.set(foreign, { name: foreign, status: "running", labels: ["infinite-smoke"] });
  t.mock.method(console, "error", () => {});
  await assert.rejects(cleanupSmoke(host, config), /cleanup incomplete/);
  assert.ok(calls.every(call => call.method === "GET"));
  const saved = reopen();
  assert.equal(saved.ledger.get(pending)?.state, "retiring");
  assert.equal(saved.ledger.get(foreign)?.state, "creating");
  sprites.set(pending, { name: pending, status: "running", labels: ["infinite-smoke", saved.ownerLabel] });
  sprites.get(foreign)!.labels = [saved.ownerLabel];
  await assert.rejects(cleanupSmoke(saved, config), /cleanup incomplete/);
  assert.equal(reopen().ledger.get(pending)?.state, "deleted");
  assert.deepEqual([...sprites.keys()], [foreign]);
  assert.ok(!calls.some(call => call.method !== "GET" && call.url.includes(foreign)));
});
