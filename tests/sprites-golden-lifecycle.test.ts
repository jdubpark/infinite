import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import { fixture, image, request } from "./sprite-launch-fake.js";

test("two projects take turns launching members without losing either golden between reservations", async t => {
  const { host, dir, key, config, golden, sprites, reopen } = await fixture(t);
  const launches = new SpriteLaunches(host, new SpriteLaunchStore(dir, key));
  const sweep = new SpriteSweep(config, host.ledger, host.api, host.ownerLabel, Date.now, name => launches.held(name));
  await launches.recover();
  await host.gate.refresh();
  const sources = new Map<string, string>();
  for (const projectId of ["one", "two"]) {
    const built = await golden.ensure({ ...image, projectId }, () => Readable.from(["bundle"]));
    assert.equal(built.status, "ready");
    sources.set(projectId, built.name);
  }
  assert.equal(new Set(sources.values()).size, 2);
  for (const wave of [1, 2]) {
    for (const [projectId, source] of sources) {
      await sweep.sweep();
      for (const name of sources.values()) {
        assert.ok(sprites.has(name));
        assert.equal(reopen().ledger.get(name)?.golden?.superseded, false);
      }
      const reused = await golden.ensure({ ...image, projectId }, () => assert.fail("Unexpected rebuild"));
      assert.equal(reused.status, "ready");
      assert.equal(reused.name, source);
      const input = request(source, projectId + wave);
      input.owner.runId = projectId;
      input.seed.baseCommit = image.commit;
      const member = await launches.launch(input);
      assert.equal(member.status, "started");
      assert.equal(reopen().ledger.get(member.name)?.source, source);
      host.ledger.retire(member.name, new Date(0).toISOString());
      await sweep.sweep();
      assert.equal(sprites.has(member.name), false);
    }
  }
});
