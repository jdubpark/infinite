import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore, type LaunchOperation } from "../packages/host/src/sprites/launch-store.js";
import { SPRITE_HOME } from "../packages/host/src/sprites/launch-spec.js";
import { fixture, image, request, seed } from "./sprite-launch-fake.js";

test("a golden refuses agent startup files and scheduled jobs before sealing the checkpoint", async t => {
  const { host, golden, state, dir, calls } = await fixture(t);
  await host.gate.refresh();
  const input = { ...image, setup: { command: "make", args: [] }, setupDigest: "f".repeat(64) };
  const home = SPRITE_HOME.slice(1);
  const allowed = join(home, ".local/share/cache/data");
  for (const entry of [
    join(home, ".profile"), join(home, ".bashrc"), join(home, ".config/systemd/user/demo.service"),
    join(home, ".local/share/systemd/user/default.target.wants/demo.service"), join(home, ".config/autostart/demo.desktop"),
    join(home, ".config"), "var/lib/systemd/linger/agent", "var/spool/cron/crontabs/agent", "var/spool/cron/atjobs/job", allowed,
  ]) {
    const guest = mkdtempSync(join(dir, "guest-"));
    mkdirSync(join(guest, home), { recursive: true });
    let checked = false;
    state.execExit = ({ user, argv: [file, ...args] }) => {
      if (file === "make") {
        const target = join(guest, entry);
        mkdirSync(dirname(target), { recursive: true });
        if (entry === join(home, ".config")) symlinkSync("missing", target);
        else writeFileSync(target, "");
      }
      if (file !== "/usr/bin/python3" || !args.includes("check")) return 0;
      assert.equal(user, "root");
      const result = spawnSync(file, args, { cwd: guest, timeout: 5000 });
      assert.ifError(result.error);
      assert.equal(result.stderr.toString(), "");
      checked = true;
      return result.status!;
    };
    const result = golden.ensure(input, () => Readable.from(["bundle"]));
    if (entry === allowed) assert.equal((await result).status, "ready");
    else await assert.rejects(result, /project autostart check failed with exit status 1/);
    assert.ok(checked, entry);
  }
  assert.equal(calls.filter(call => call.url.endsWith("/checkpoint")).length, 1);
});

test("a late autostart rejection after lockdown prevents a checkpoint even without setup", async t => {
  const { build, state, calls, commands } = await fixture(t);
  state.execExit = command => command.argv.includes("seal") ? 9 : 0;
  await assert.rejects(build(), /checkpoint autostart check failed with exit status 9/);
  assert.equal(commands.at(-1)?.user, "root");
  assert.ok(commands.at(-2)?.argv.some(arg => arg.endsWith("/sandbox.js")));
  assert.equal(calls.some(call => call.url.endsWith("/checkpoint")), false);
});

test("a fork cannot open its home or run agent commands when initial lockdown fails", async t => {
  const { build, host, dir, key, commands, state, services } = await fixture(t);
  const source = await build();
  const before = commands.length;
  state.execExit = command => command.argv.some(arg => arg.endsWith("/sandbox.js")) ? 7 : 0;
  const launches = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), { openSeed: seed });
  const result = await launches.launch(request(source));
  assert.equal(result.status, "failed");
  assert.match(result.reason, /fork lockdown.*7/);
  assert.equal(commands.length, before + 1);
  assert.equal(commands[before].user, "root");
  assert.equal(commands[before].argv.at(-1), "fork");
  assert.equal(host.ledger.get(result.name)?.state, "retiring");
  assert.equal(services.size, 0);
});

test("recovery after seeding locks down again and refuses a failed home audit before writing launch files", async t => {
  const { build, host, dir, key, commands, state, reopen, services } = await fixture(t);
  const crash = new Error("interrupted");
  class Crash extends SpriteLaunchStore {
    override save(operation: LaunchOperation) {
      super.save(operation);
      if (operation.phase === "seeded") throw crash;
    }
  }
  const launch = request(await build());
  const launches = new SpriteLaunches(host, new Crash(dir, key), { openSeed: seed });
  await assert.rejects(launches.launch(launch), error => error === crash);
  const before = commands.length;
  state.execExit = command => command.argv.includes("open") ? 6 : 0;
  const store = new SpriteLaunchStore(dir, key);
  await new SpriteLaunches(reopen(), store, { openSeed: seed }).recover();
  const result = store.get(launch.owner);
  assert.ok(result);
  assert.equal(result.phase, "failed");
  assert.match(result.reason, /fork lockdown.*6/);
  assert.ok(commands[before].argv.some(arg => arg.endsWith("/sandbox.js")));
  assert.ok(commands.slice(before).every(command => command.user === "root"));
  assert.equal(services.size, 0);
});
