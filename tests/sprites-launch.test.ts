import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { GoldenSprites, goldenKey } from "../packages/host/src/sprites/golden.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore, type LaunchOperation, type LaunchRequest } from "../packages/host/src/sprites/launch-store.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import { account, base, fixture, hookToken, image, publicOnly, request, seed, started, teamInput } from "./sprite-launch-fake.js";

test("the HTTP client maps exec options, service streams, bounded logs, config, leases and checkpoint deletion", async t => {
  const { api, calls, sprites, state } = await fixture(t);
  const name = "member";
  sprites.set(name, { name, labels: [], status: "running" });
  const input = { argv: ["id", "-u", "agent"], user: "agent", cwd: "/work", env: { LANG: "C" } };
  assert.deepEqual(await api.exec(name, { ...input, timeoutMs: 600000, maxOutputBytes: 512 }),
    { exitStatus: 0, stdout: "1201\n", stderr: "", truncated: false });
  assert.deepEqual(calls[0], { method: "POST", url: "/v1/sprites/member/exec",
    body: { ...input, timeout_ms: 600000, max_output_bytes: 512, stream: false } });
  await assert.rejects(api.exec(name, { ...input, timeoutMs: 600001 }));
  const definition = { process: { argv: ["server"] }, restart: "always" as const };
  await api.putService(name, "job", definition);
  assert.deepEqual(await api.getService(name, "job"), definition);
  state.logs = "discard" + "b".repeat(4096);
  assert.equal(await api.serviceLogs(name, "job", { tailBytes: 4096 }), "b".repeat(4096));
  await api.deleteService(name, "job");
  assert.equal(await api.getService(name, "job"), undefined);
  await api.updateSprite(name, { labels: ["a"], config: { auto_idle: false } });
  await api.setKeepAwake(name, 2000);
  await api.setKeepAwake(name, null);
  await api.checkpoint(name, "first");
  assert.deepEqual(await api.listCheckpoints(name), [{ id: "first" }]);
  await api.deleteCheckpoint(name, "first");
  assert.deepEqual(calls.slice(1).map(call => call.method + " " + call.url.slice("/v1/sprites/member".length)), [
    "PUT /services/job", "GET /services/job", "GET /services/job/logs", "DELETE /services/job", "GET /services/job",
    "PUT ", "POST /keep-awake", "DELETE /keep-awake", "POST /checkpoint", "GET /checkpoints", "DELETE /checkpoints/first",
  ]);
  assert.deepEqual(calls[6].body, { labels: ["a"], config: { auto_idle: false } });
  assert.deepEqual(calls[7].body, { duration_ms: 2000 });
  state.refuseService = true;
  state.logs = hookToken;
  await assert.rejects(api.putService(name, "job", definition), error => {
    assert.ok(error instanceof Error);
    publicOnly(error.stack);
    return /put service/.test(error.message);
  });
});

test("a pinned golden builds once under separate accounts, caches identity across restart and protects its active users", async t => {
  const { host, reopen, config, calls, commands, streams, dir, key, sprites, api } = await fixture(t);
  const input = { ...image, agy: { version: "1.5.30", installer: ["install-agy", "{version}"] } };
  const golden = new GoldenSprites(host);
  await host.gate.refresh();
  const make = () => golden.ensure(input, () => Readable.from(["golden"]));
  const [first, second] = await Promise.all([make(), make()]);
  assert.equal(first.status, "ready");
  assert.deepEqual(first, second);
  assert.match(first.name, /^test-g-[0-9a-f]{32}$/);
  assert.equal(first.checkpoint, "golden-" + first.key.slice(0, 16));
  assert.deepEqual(first.user, account);
  const record = reopen().ledger.get(first.name)!;
  assert.deepEqual(record.owner, { kind: "golden", key: first.key });
  assert.deepEqual(record.golden?.user, account);
  assert.equal(record.state, "live");
  assert.deepEqual(calls[1].body, { name: first.name, labels: [host.ownerLabel], config: { auto_idle: false } });
  assert.deepEqual(calls.slice(-2).map(call => [call.method, call.url, call.body]), [
    ["PUT", "/v1/sprites/" + first.name, { config: { auto_idle: false } }],
    ["POST", "/v1/sprites/" + first.name + "/checkpoint", { id: first.checkpoint }],
  ]);
  const root = commands.filter(cmd => cmd.user === "root");
  assert.equal(root.length, 2);
  assert.match(root[0].argv.join(" "), /nodejs\.org.*|node-v/);
  assert.match(root[0].argv.join(" "), /useradd.*agent/);
  assert.ok(root[0].argv.includes(image.nodeVersion));
  assert.match(root[1].argv.join(" "), /chown -hR root:root \/opt\/infinite/);
  const agent = commands.filter(cmd => cmd.user !== "root");
  assert.ok(agent.every(cmd => cmd.user === "agent"));
  assert.deepEqual(agent.slice(0, 2).map(cmd => cmd.argv), [["id", "-u", "agent"], ["id", "-g", "agent"]]);
  assert.ok(agent.some(cmd => cmd.argv.includes("@anthropic-ai/claude-code@" + image.claudeVersion)));
  assert.ok(agent.some(cmd => cmd.argv.join(" ") === "install-agy 1.5.30"));
  assert.ok(agent.some(cmd => cmd.argv.join(" ") === "git init --quiet " + SPRITE_WORK));
  assert.ok(agent.some(cmd => cmd.argv.includes(image.lockHash)));
  assert.match(streams[0].command.argv.join(" "), /git fetch/);
  assert.equal(streams[0].bytes.toString(), "golden");
  const build = agent.filter(cmd => cmd.argv[0] === "npm" && cmd.cwd === SPRITE_WORK);
  assert.deepEqual(build.map(cmd => cmd.argv.join(" ")), [
    "npm ci --ignore-scripts", "npm rebuild node-pty --nodedir=/usr/local",
    "npm run build -w @infinite/attention", "npm run build -w @infinite/remote", "npm run build -w @infinite/host",
  ]);
  for (const cmd of build) {
    assert.equal(cmd.env?.npm_config_script_shell, "/home/agent/.infinite/bin/sh");
    assert.ok(cmd.env?.PATH.startsWith("/home/agent/.infinite/bin:"));
  }
  const reused = await new GoldenSprites(reopen()).ensure(input, () => assert.fail("unexpected bundle"));
  assert.deepEqual(reused, first);
  assert.equal(calls.filter(call => call.method === "POST" && call.url === "/v1/sprites").length, 1);
  for (const change of [{ commit: base }, { lockHash: "d".repeat(64) }, { claudeVersion: "2.2.0" },
    { nodeVersion: "22.24.0" }, { agy: { ...input.agy, version: "1.5.31" } }])
    assert.notEqual(goldenKey({ ...input, ...change }), first.key);
  assert.throws(() => goldenKey({ ...input, claudeVersion: "latest" }));
  const launch = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), { openSeed: seed });
  const member = await launch.launch(request(first.name));
  assert.equal(member.status, "started");
  await golden.ensure(image, () => Readable.from(["replacement"]));
  const sweep = new SpriteSweep(config, host.ledger, api, host.ownerLabel);
  await sweep.sweep();
  assert.ok(sprites.has(first.name));
  host.ledger.retire(member.name, new Date(0).toISOString());
  await sweep.sweep();
  assert.equal(host.ledger.get(member.name)?.state, "deleted");
  await sweep.sweep();
  assert.equal(sprites.has(first.name), false);
  assert.equal(reopen().ledger.get(first.name)?.state, "deleted");
});

test("a member publishes each sealed phase, the delta and overlay, private files and a single supervised start", async t => {
  const { host, build, calls, commands, streams, dir, key, reopen, state } = await fixture(t);
  const source = await build();
  const phases: string[] = [];
  const input = request(source);
  input.seed.changes = { snapshot: "snapshot", deleted: ["gone", "old/file"] };
  const disk = new SpriteLaunchStore(dir, key);
  class Observe extends SpriteLaunchStore {
    override save(value: LaunchOperation) {
      super.save(value);
      assert.ok(host.launches.active.has(value.name));
      assert.deepEqual(disk.get(input.owner), value);
      phases.push(value.phase);
    }
  }
  const opened: unknown[] = [];
  let reserved: string | undefined;
  state.onFork = name => {
    assert.equal(name, reserved);
    assert.ok(host.launches.active.has(name));
    assert.equal(reopen().ledger.get(name)?.source, source);
    assert.equal(disk.get(input.owner)?.phase, "reserved");
  };
  const launches = new SpriteLaunches(host, new Observe(dir, key), {
    openSeed(info) { opened.push(info); return seed(info); },
    async onReserved(_owner, name) { reserved = name; },
  });
  const [result, retry] = await Promise.all([launches.launch(input), launches.launch(input)]);
  assert.equal(result.status, "started");
  assert.deepEqual(result, retry);
  assert.deepEqual(result.record, started);
  assert.deepEqual(phases, ["reserved", "forked", "seeded", "written", "started"]);
  assert.equal(host.launches.active.size, 0);
  assert.equal(reopen().ledger.get(result.name)?.state, "live");
  const range = { owner: input.owner, goldenCommit: image.commit, baseCommit: base };
  assert.deepEqual(opened, [range, { ...range, snapshot: "snapshot" }]);
  const fork = calls.filter(call => call.url.endsWith("/fork"));
  assert.equal(fork.length, 1);
  assert.deepEqual(fork[0].body, {
    id: "golden-" + goldenKey(image).slice(0, 16), new_sprite_name: result.name, labels: [host.ownerLabel, "infinite-member"],
  });
  const [bundle, archive, context, launch] = streams.slice(1);
  assert.equal(bundle.command.cwd, SPRITE_WORK);
  assert.match(bundle.command.argv.join(" "), /git fetch/);
  assert.equal(bundle.bytes.toString(), "delta-bundle");
  assert.equal(archive.bytes.toString(), '["gone","old/file"]\nchanged-files');
  for (const stream of [bundle, archive, context]) assert.equal(stream.command.user, "agent");
  assert.equal(context.command.argv.at(-1), ".git/infinite-team-context.json");
  assert.deepEqual(JSON.parse(context.bytes.toString()), { brief: teamInput });
  const dirName = "/var/lib/infinite-runner/member";
  assert.ok(commands.some(cmd => cmd.user === "root" && cmd.argv.join(" ") === "install -d -m 0700 " + dirName));
  assert.equal(launch.command.user, "root");
  assert.deepEqual(launch.command.argv, ["install", "-m", "0600", "/dev/stdin", dirName + "/launch.json"]);
  const written = JSON.parse(launch.bytes.toString());
  assert.deepEqual(written.argv, input.spec.argv);
  assert.equal(written.hookToken, hookToken);
  assert.deepEqual(written.user, account);
  assert.deepEqual(calls.find(call => call.method === "PUT" && call.url.endsWith("/services/member-runner"))?.body, {
    process: { argv: ["/usr/local/bin/node", "/opt/infinite/packages/host/dist/sprites/runner.js",
      "serve", "--dir", dirName] }, restart: "always",
  });
  const poll = commands.at(-1)!;
  assert.deepEqual(poll.argv, ["head", "-c", "65536", dirName + "/out.jsonl"]);
  assert.equal(poll.user, "root");
  assert.equal(poll.max_output_bytes, 65536);
  publicOnly([result, disk.all()]);
});

test("a hold makes no request and invalid guest identity, host credentials and unsafe deletions never reserve a name", async t => {
  const { build, reopen, dir, key, calls } = await fixture(t);
  const input = request(await build());
  const host = reopen();
  const before = calls.length;
  const service = new SpriteLaunches(host, new SpriteLaunchStore(dir, key));
  const held = await service.launch(input);
  assert.deepEqual(held, { status: "held", cause: "unmeasured", reason: "The host has no recent Sprite usage figures." });
  for (const env of [{ HOME: "/root" }, { GITHUB_TOKEN: hookToken }, { CLAUDE_CODE_OAUTH_TOKEN: hookToken }]) {
    await assert.rejects(service.launch({ ...input, spec: { ...input.spec, env } } as LaunchRequest), error => {
      assert.ok(error instanceof Error);
      publicOnly(error.stack);
      return true;
    });
  }
  await assert.rejects(service.launch({ ...input, spec: { ...input.spec, user: { ...account, uid: 1 } } }));
  await assert.rejects(service.launch({ ...input, seed: { baseCommit: base, changes: { snapshot: "s", deleted: ["../unsafe"] } } }));
  assert.deepEqual(service.store.all(), []);
  assert.equal(host.ledger.records().length, 1);
  assert.equal(host.launches.active.size, 0);
  assert.equal(calls.length, before);
});

test("a settled reservation deletes the created Sprite and records a launch failure", async t => {
  const { host, build, state, calls, sprites, dir, key } = await fixture(t);
  const input = request(await build());
  state.onFork = name => host.ledger.markDeleted(name);
  const service = new SpriteLaunches(host, new SpriteLaunchStore(dir, key));
  const result = await service.launch(input);
  assert.equal(result.status, "failed");
  assert.ok(!sprites.has(result.name));
  assert.equal(service.store.get(input.owner)?.phase, "failed");
  assert.equal(host.launches.active.size, 0);
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.url, "/v1/sprites/" + result.name);
});

test("a partial started line times out, records only a safe diagnostic, retires the Sprite and deletes the service", async t => {
  const { host, build, state, calls, services, dir, key } = await fixture(t);
  const input = request(await build());
  state.out = JSON.stringify(started);
  const service = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), { openSeed: seed, startedTimeoutMs: 100 });
  const result = await service.launch(input);
  assert.equal(result.status, "failed");
  assert.match(result.reason, /ENOENT/);
  assert.equal(host.ledger.get(result.name)?.state, "retiring");
  assert.ok(!services.has(result.name));
  assert.ok(calls.some(call => call.url.endsWith("/services/member-runner/logs")));
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.url, "/v1/sprites/" + result.name + "/services/member-runner");
  publicOnly([service.store.all(), result]);
});

test("a denied labels override inherits ownership and updates the fork, while a lost response reuses the name", async t => {
  const { host, build, state, calls, sprites, dir, key } = await fixture(t);
  const source = await build();
  const launches = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), { openSeed: seed });
  state.denyLabels = true;
  const fallback = await launches.launch(request(source));
  assert.equal(fallback.status, "started");
  assert.ok(sprites.get(fallback.name)?.labels.includes(host.ownerLabel));
  const update = calls.find(call => call.method === "PUT" && call.url === "/v1/sprites/" + fallback.name);
  assert.deepEqual(update?.body, { labels: [host.ownerLabel, "infinite-member"] });
  state.denyLabels = false;
  state.loseForkReply = true;
  const offset = calls.length;
  const lost = await launches.launch(request(source, "retry"));
  assert.equal(lost.status, "started");
  assert.equal(calls.slice(offset).filter(call => call.url.endsWith("/fork")).length, 1);
});
