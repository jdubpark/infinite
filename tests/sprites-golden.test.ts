import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { GoldenSprites } from "../packages/host/src/sprites/golden.js";
import { fixture, image, publicOnly, token } from "./sprite-launch-fake.js";

test("a failed host publish stops the golden before the dependency probe and checkpoint", async t => {
  const { build, commands, calls, state } = await fixture(t);
  state.execExit = command => command.argv.some(arg => arg.includes("check_permissions /opt/infinite")) ? 1 : 0;
  await assert.rejects(build(), /host publish failed with exit status 1/);
  const publish = commands.at(-1)!;
  assert.equal(publish.user, "root");
  assert.match(publish.argv.join(" "), /sha256sum --check --status/);
  const manifest = publish.argv.at(-1)!;
  for (const file of ["runner", "runner-account", "sandbox", "sandbox-rules", "gateway", "workspace-trust"]) {
    assert.ok(manifest.split("\n").some(line => /^[0-9a-f]{64}  /.test(line) && line.endsWith("/" + file + ".ts")));
  }
  assert.equal(calls.some(call => call.url.endsWith("/checkpoint")), false);
});

test("the golden permission check rejects world-writable and build-user-owned directories", async t => {
  const { build, commands, dir } = await fixture(t);
  await build();
  const publish = commands.find(cmd => cmd.argv[3]?.includes("check_permissions /opt/infinite"));
  assert.ok(publish);
  const definition = publish.argv[3].match(/check_permissions\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(definition);
  const inspect = (path: string) => spawnSync("/bin/sh", [
    "-eu", "-c", definition + '\ncheck_permissions "$1" -maxdepth 0', "permissions", path,
  ], { encoding: "utf8" });
  const root = inspect("/");
  assert.equal(root.status, 0, root.stderr);
  assert.equal(lstatSync("/tmp").uid, 0);
  assert.equal(lstatSync("/tmp").mode & 0o6002, 0o002);
  assert.equal(inspect("/tmp").status, 1);
  assert.notEqual(lstatSync(dir).uid, 0);
  assert.equal(inspect(dir).status, 1);
});

test("a failed agent lockdown keeps the image out of the checkpoint list and reports only the step and exit status", async t => {
  const { build, host, reopen, calls, state } = await fixture(t);
  state.execExit = command => command.argv.some(arg => arg.endsWith("/sandbox.js")) ? 7 : 0;
  await assert.rejects(build(), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /management API lockdown failed with exit status 7/);
    publicOnly(error.stack);
    return true;
  });
  assert.equal(calls.some(call => call.url.endsWith("/checkpoint")), false);
  assert.equal(host.launches.active.size, 0);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

test("a canceled build releases its reservation to cleanup and does not open a bundle", async t => {
  const { host, state, reopen } = await fixture(t);
  await host.gate.refresh();
  const controller = new AbortController();
  state.execExit = () => { controller.abort(new Error(token)); return 0; };
  let opened = false;
  await assert.rejects(new GoldenSprites(host).ensure(image, () => {
    opened = true;
    return Readable.from([]);
  }, controller.signal), error => {
    assert.ok(error instanceof Error);
    publicOnly(error.stack);
    return true;
  });
  assert.equal(opened, false);
  assert.equal(host.launches.active.size, 0);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

test("the host leaves an unowned cached golden in the ledger and refuses to mutate or replace it", async t => {
  const { build, host, calls, sprites, reopen } = await fixture(t);
  const name = await build();
  sprites.get(name)!.labels = [];
  const prior = calls.length;
  await assert.rejects(new GoldenSprites(host).ensure(image, () => assert.fail("unexpected bundle")), /owner label/);
  assert.ok(calls.slice(prior).every(call => call.method === "GET"));
  assert.deepEqual(reopen().ledger.records().map(record => [record.name, record.state]), [[name, "live"]]);
  assert.equal(host.launches.active.size, 0);
});

test("a transient stop failure retries without repeating the checkpoint or enabling auto idle", async t => {
  const { build, state, calls, api } = await fixture(t);
  state.stopErrors.push(503, 429);
  const name = await build();
  const source = await api.getSprite(name);
  assert.equal(source?.status, "stopped");
  assert.equal(source.autoIdle, false);
  assert.equal(calls.filter(call => call.url.endsWith("/checkpoint")).length, 1);
  assert.deepEqual(calls.filter(call => call.url.endsWith("/stop")).map(call => call.body), Array(3).fill({ cold: true }));
});

test("the host cannot activate a checkpoint when the stop stream ends before confirmation", async t => {
  const { build, state, reopen } = await fixture(t);
  state.stopEvent = { type: "sprite_status", status: "stopping", data: token };
  await assert.rejects(build(), /golden stop failed/);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

test("a warm stop event cannot confirm a cold golden stop", async t => {
  const { build, state, reopen } = await fixture(t);
  state.stopEvent = { type: "sprite_stopped", status: "warm_stopped" };
  await assert.rejects(build(), /golden stop failed/);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});
