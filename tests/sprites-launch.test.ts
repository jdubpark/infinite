import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { GoldenSprites, goldenKey } from "../packages/host/src/sprites/golden.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { launchId, SpriteLaunchStore, type LaunchOperation, type LaunchRequest } from "../packages/host/src/sprites/launch-store.js";
import { CODEX_EXEC_ARGV, SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import { account, base, fixture, hookToken, image, publicOnly, request, seed, started, teamInput, token } from "./sprite-launch-fake.js";

test("worker tokens request only seven days of read and exec for one Sprite", async t => {
  const { api, calls, state } = await fixture(t);
  assert.equal(await api.workerToken("member"), state.workerToken);
  assert.deepEqual(calls, [{ method: "POST", url: "/v1/tokens/attenuate",
    body: { ttl: 604800, sprites: { member: ["read", "exec"] } } }]);
  state.workerToken = token;
  await assert.rejects(api.workerToken("member"), /did not narrow/);
});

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
  await api.stopSprite(name);
  assert.deepEqual(calls.at(-1), { method: "POST", url: "/v1/sprites/member/stop", body: undefined });
  assert.equal(sprites.get(name)?.status, "warm_stopped");
  state.refuseService = true;
  state.logs = hookToken;
  await assert.rejects(api.putService(name, "job", definition), error => {
    assert.ok(error instanceof Error);
    publicOnly(error.stack);
    return /put service/.test(error.message);
  });
});

test("a pinned golden builds once under separate accounts, caches identity across restart and protects its active users", async t => {
  const { host, reopen, config, calls, commands, streams, dir, key, sprites, api, golden, installation } = await fixture(t);
  const input = { ...image, agy: { version: "1.5.30", installer: ["install-agy", "{version}"] } };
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
  assert.deepEqual(calls.filter(call => call.method !== "GET").slice(-3).map(call => [call.method, call.url, call.body]), [
    ["PUT", "/v1/sprites/" + first.name, { config: { auto_idle: false } }],
    ["POST", "/v1/sprites/" + first.name + "/checkpoint", { id: first.checkpoint }],
    ["POST", "/v1/sprites/" + first.name + "/stop", { cold: true }],
  ]);
  assert.equal(sprites.get(first.name)?.status, "stopped");
  const root = commands.filter(cmd => cmd.user === "root");
  assert.equal(root.length, 6);
  assert.match(root[0].argv.join(" "), /nodejs\.org.*|node-v/);
  assert.match(root[0].argv.join(" "), /useradd.*agent/);
  assert.ok(root[0].argv.includes(image.nodeVersion));
  const runtimeDigest = createHash("sha256").update(streams[0].bytes).digest("hex");
  assert.ok(root[1].argv.includes(runtimeDigest));
  assert.match(root[2].argv.join(" "), /chown -hR root:root \/opt\/infinite/);
  assert.deepEqual(root[3].argv, ["/usr/local/bin/node", "/opt/infinite/packages/host/dist/sprites/sandbox.js",
    String(account.uid), String(account.gid)]);
  const agent = commands.filter(cmd => cmd.user !== "root");
  assert.ok(agent.every(cmd => cmd.user === "agent" && cmd.cwd?.startsWith("/")));
  assert.deepEqual(agent.slice(0, 2).map(cmd => cmd.argv), [["id", "-u", "agent"], ["id", "-g", "agent"]]);
  assert.ok(agent.some(cmd => cmd.argv.includes("@anthropic-ai/claude-code@" + image.claudeVersion)));
  assert.ok(agent.some(cmd => cmd.argv[0] === "node" && /hasCompletedOnboarding: true.*bypassPermissionsModeAccepted: true/.test(cmd.argv[2] ?? "")));
  assert.ok(agent.some(cmd => cmd.argv.join(" ") === "install-agy 1.5.30"));
  assert.ok(agent.some(cmd => cmd.argv.join(" ") === "git init --quiet " + SPRITE_WORK));
  assert.match(streams[1].command.argv.join(" "), /git fetch/);
  assert.equal(streams[1].bytes.toString(), "golden");
  assert.ok(agent.some(cmd => cmd.cwd !== SPRITE_WORK && cmd.argv.join(" ") === "npm rebuild node-pty --nodedir=/usr/local"));
  assert.ok(agent.some(cmd => cmd.argv.includes("--no-global-search-paths")));
  assert.ok(!agent.some(cmd => cmd.cwd === SPRITE_WORK && cmd.argv[0] === "npm"));
  const reused = await new GoldenSprites(reopen(), installation).ensure(input, () => assert.fail("unexpected bundle"));
  assert.deepEqual(reused, first);
  assert.equal(calls.filter(call => call.method === "POST" && call.url === "/v1/sprites").length, 1);
  const pinned = { ...input, runtimeDigest };
  assert.equal(goldenKey(pinned), first.key);
  assert.equal(goldenKey({ ...pinned, commit: base }), first.key);
  for (const change of [{ projectId: "other" }, { runtimeDigest: "d".repeat(64) }, { claudeVersion: "2.2.0" },
    { nodeVersion: "22.24.0" }, { agy: { ...input.agy, version: "1.5.31" } }, { agy: { ...input.agy, installer: ["other", "{version}"] } }])
    assert.notEqual(goldenKey({ ...pinned, ...change }), first.key);
  const setup = { command: "npm", args: ["ci", "--ignore-scripts"] };
  const setupDigest = "c".repeat(64);
  const withSetup = goldenKey({ ...pinned, setup, setupDigest });
  assert.notEqual(withSetup, first.key);
  assert.equal(goldenKey({ ...pinned, setupDigest, commit: base, setup: { args: [...setup.args], command: setup.command } }), withSetup);
  assert.notEqual(goldenKey({ ...pinned, setup, setupDigest: "d".repeat(64) }), withSetup);
  assert.throws(() => goldenKey({ ...pinned, setup }));
  for (const change of [{ command: "other" }, { args: ["ci"] }, { args: ["ci --ignore-scripts"] }])
    assert.notEqual(goldenKey({ ...pinned, setupDigest, setup: { ...setup, ...change } }), withSetup);
  assert.throws(() => goldenKey({ ...pinned, claudeVersion: "latest" }));
  const sweep = new SpriteSweep(config, host.ledger, api, host.ownerLabel,
    () => Date.now() + (config.orphanGraceMinutes + 1) * 60_000,
    name => launch.held(name));
  const launch = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), {
    openSeed: seed,
    async onReserved(_owner, name) {
      const replacement = await golden.ensure(image, () => Readable.from(["replacement"]));
      assert.equal(replacement.status, "ready");
      assert.equal(host.ledger.get(first.name)?.golden?.superseded, true);
      await sweep.sweep();
      assert.equal(host.ledger.get(name)?.state, "creating");
      assert.equal(host.ledger.get(first.name)?.state, "live");
    },
  });
  await launch.recover();
  const member = await launch.launch(request(first.name));
  assert.equal(member.status, "started");
  assert.equal(sprites.get(member.name)?.config?.auto_idle, false);
  await sweep.sweep();
  assert.ok(sprites.has(first.name));
  host.ledger.retire(member.name, new Date(0).toISOString());
  await sweep.sweep();
  assert.equal(host.ledger.get(member.name)?.state, "deleted");
  assert.equal(host.ledger.get(first.name)?.state, "live");
  assert.ok(sprites.has(first.name));
  await sweep.sweep();
  assert.equal(sprites.has(first.name), false);
  assert.equal(reopen().ledger.get(first.name)?.state, "deleted");
});

test("a member publishes each sealed phase, the delta and overlay, private files and a single supervised start", async t => {
  const { host, build, calls, commands, streams, dir, key, reopen, state } = await fixture(t);
  const source = await build();
  const phases: string[] = [];
  const input = request(source);
  input.spec.gateways = [{ env: "ANTHROPIC_BASE_URL", connector: "connector_test" }];
  input.spec.env = { NO_PROXY: "127.0.0.1,localhost" };
  state.out = "{bad\n{}\n" + state.out;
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
    id: host.ledger.get(source)?.golden?.checkpoint, new_sprite_name: result.name, labels: [host.ownerLabel, "infinite-member"],
  });
  const [bundle, archive, context, launch] = streams.slice(2);
  assert.equal(bundle.command.cwd, SPRITE_WORK);
  assert.match(bundle.command.argv.join(" "), /git fetch/);
  assert.equal(bundle.bytes.toString(), "delta-bundle");
  assert.equal(archive.bytes.toString(), '["gone","old/file"]\nchanged-files');
  for (const stream of [bundle, archive, context]) assert.equal(stream.command.user, "agent");
  assert.equal(context.command.argv.at(-1), ".git/infinite-team-context.json");
  assert.deepEqual(JSON.parse(context.bytes.toString()), { brief: teamInput });
  const dirName = "/var/lib/infinite-runner/member";
  const memberDir = commands.findIndex(cmd => cmd.user === "root" && cmd.argv.join(" ") === "install -d -m 0700 " + dirName);
  assert.ok(memberDir > 0);
  assert.equal(commands[memberDir - 1].user, "root");
  assert.deepEqual(commands[memberDir - 1].argv, ["install", "-d", "-m", "0755", "-o", "root", "-g", "root", "/var/lib/infinite-runner"]);
  assert.equal(launch.command.user, "root");
  assert.deepEqual(launch.command.argv, ["install", "-m", "0600", "/dev/stdin", dirName + "/launch.json"]);
  const written = JSON.parse(launch.bytes.toString());
  assert.deepEqual(written.argv, input.spec.argv);
  assert.equal(written.hookToken, hookToken);
  assert.deepEqual(written.user, account);
  assert.deepEqual(written.gateways, input.spec.gateways);
  assert.equal(written.env.NO_PROXY, "127.0.0.1,localhost");
  assert.equal(written.env.npm_config_script_shell, undefined);
  assert.ok(commands.every(cmd => cmd.user !== "agent" || cmd.cwd?.startsWith("/")));
  assert.deepEqual(calls.find(call => call.method === "PUT" && call.url.endsWith("/services/member-runner"))?.body, {
    process: { argv: ["/usr/bin/sudo", "-n", "/usr/local/bin/node", "/opt/infinite/packages/host/dist/sprites/runner.js",
      "serve", "--dir", dirName] }, restart: "always",
  });
  const poll = commands.at(-1)!;
  assert.deepEqual(poll.argv, ["head", "-c", "65536", dirName + "/out.jsonl"]);
  assert.equal(poll.user, "root");
  assert.equal(poll.max_output_bytes, 65536);
  publicOnly([result, disk.all()]);
});

test("a Codex member launches without the runner and nothing of the host login reaches the Sprite", async t => {
  const { host, build, calls, commands, streams, dir, key } = await fixture(t);
  const marker = () => "marker-" + randomBytes(12).toString("hex");
  const secrets = [marker(), marker(), marker(), marker()];
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    OPENAI_API_KEY: secrets[0], tokens: { access_token: secrets[1], refresh_token: secrets[2], id_token: secrets[3] },
  }));
  const input = request(await build());
  input.spec = { ...input.spec, argv: [...CODEX_EXEC_ARGV], provider: "codex", env: {}, gateways: [] };
  const store = new SpriteLaunchStore(dir, key);
  const launches = new SpriteLaunches(host, store, { openSeed: seed });
  const before = calls.length;
  const result = await launches.launch(input);
  assert.equal(result.status, "started");
  assert.ok(!("record" in result));
  assert.deepEqual(store.get(input.owner), { name: result.name, owner: input.owner, phase: "started", provider: "codex" });
  const wire = calls.slice(before);
  assert.ok(!wire.some(call => call.url.includes("/services")));
  assert.ok(!commands.some(cmd => cmd.argv.some(arg => arg.includes("infinite-runner") || arg.endsWith("launch.json"))));
  assert.ok(!streams.some(({ command }) => command.argv.some(arg => arg.endsWith("launch.json"))));
  assert.ok(!commands.some(cmd => cmd.argv.includes("head") && cmd.argv.some(arg => arg.endsWith("out.jsonl"))));
  const context = streams.find(({ command }) => command.argv.at(-1) === ".git/infinite-team-context.json");
  assert.deepEqual(JSON.parse(context!.bytes.toString()), { brief: teamInput });
  const scratch = commands.find(cmd => cmd.argv[0] === "install" && cmd.argv.includes(SPRITE_SCRATCH));
  assert.ok(scratch);
  assert.equal(scratch.user, "agent");
  const seen = JSON.stringify({
    wire, commands, streams: streams.map(({ command, bytes }) => ({ command, bytes: bytes.toString() })), saved: store.all(), result,
  });
  for (const secret of [...secrets, home, "auth.json"]) assert.ok(!seen.includes(secret), secret);
});

test("a started launch has the runner shape or the Codex shape and a damaged runner launch is never read as Codex", async t => {
  const { dir, key } = await fixture(t);
  const owner = { kind: "team-member", runId: "run", memberId: "member" } as const;
  const name = "test-member";
  const record = { k: "started", n: 1, t: 1, pid: 1, cols: 80, rows: 30 } as const;
  const runner = { phase: "started", owner, name, record } as const;
  const codex = { phase: "started", owner, name, provider: "codex" } as const;
  const store = new SpriteLaunchStore(dir, key);
  store.save(runner);
  assert.deepEqual(store.get(owner), runner);
  store.save(codex);
  assert.deepEqual(store.get(owner), codex);
  assert.throws(() => store.save({ ...codex, record } as unknown as LaunchOperation), /Invalid Sprite launch record/);
  assert.throws(() => store.save({ phase: "started", owner, name } as unknown as LaunchOperation), /Invalid Sprite launch record/);
  const id = launchId(owner);
  const path = join(dir, "sprite-launches", id);
  for (const operation of [{ phase: "started", owner, name }, { ...codex, record }, { ...runner, provider: "codex" }]) {
    writeSealed(path + ".sealed", key, "sprite-launch:" + id, { version: 1, operation });
    const reopened = new SpriteLaunchStore(dir, key);
    assert.throws(() => reopened.get(owner), /quarantined/);
    assert.ok(reopened.quarantined(owner));
    rmSync(path + ".quarantined");
  }
});

test("a hold makes no request and invalid guest identity, host credentials and unsafe deletions never reserve a name", async t => {
  const { build, reopen, dir, key, calls } = await fixture(t);
  const input = request(await build());
  const host = reopen();
  const before = calls.length;
  const service = new SpriteLaunches(host, new SpriteLaunchStore(dir, key));
  const held = await service.launch(input);
  assert.deepEqual(held, { status: "held", cause: "unmeasured", reason: "The host has no recent Sprite usage figures." });
  for (const env of [{ HOME: "/root" }, { GITHUB_TOKEN: hookToken }, { CLAUDE_CODE_OAUTH_TOKEN: hookToken },
    { ANTHROPIC_BASE_URL: "http://sprite.internal/v1/gateway/custom_api/connector_test" }, { NO_PROXY: "sprite.internal" }]) {
    await assert.rejects(service.launch({ ...input, spec: { ...input.spec, env } } as LaunchRequest), error => {
      assert.ok(error instanceof Error);
      publicOnly(error.stack);
      return true;
    });
  }
  for (const gateways of [
    [{ env: "ANTHROPIC_BASE_URL", connector: "connector_test", suffix: "/other" }],
    [{ env: "USER_INFO_OVERRIDE_URL", connector: "connector_test" }],
    [{ env: "CLOUD_CODE_URL", connector: "connector_test/other" }],
    Array(2).fill({ env: "CLOUD_CODE_URL", connector: "connector_test" }),
  ]) await assert.rejects(service.launch({ ...input, spec: { ...input.spec, gateways } } as LaunchRequest));
  await assert.rejects(service.launch({ ...input, spec: { ...input.spec, user: { ...account, uid: 1 } } }));
  await assert.rejects(service.launch({ ...input, seed: { baseCommit: base, changes: { snapshot: "s", deleted: ["../unsafe"] } } }));
  assert.deepEqual(service.store.all(), []);
  assert.equal(host.ledger.records().length, 1);
  assert.equal(host.launches.active.size, 0);
  assert.equal(calls.length, before);
});

test("a fork acknowledged after a sweep settled its reservation is deleted as a launch failure", async t => {
  const { host, build, state, calls, sprites, dir, key, config, api, reopen } = await fixture(t);
  const input = request(await build());
  const sweep = new SpriteSweep(config, host.ledger, api, host.ownerLabel,
    () => Date.now() + (config.orphanGraceMinutes + 1) * 60_000);
  state.beforeFork = async name => {
    await sweep.sweep();
    assert.equal(host.ledger.get(name)?.state, "deleted");
  };
  const service = new SpriteLaunches(host, new SpriteLaunchStore(dir, key));
  const result = await service.launch(input);
  assert.equal(result.status, "failed");
  assert.ok(!sprites.has(result.name));
  assert.equal(service.store.get(input.owner)?.phase, "failed");
  assert.equal(host.launches.active.size, 0);
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.url, "/v1/sprites/" + result.name);
  state.denyDelete = true;
  const retry = request(input.source, "pending-delete");
  const failed = await service.launch(retry);
  assert.equal(failed.status, "failed");
  const restarted = reopen();
  const operations = new SpriteLaunches(restarted, new SpriteLaunchStore(dir, key));
  await operations.recover();
  assert.equal(restarted.launches.recovered, true);
  assert.ok(sprites.has(failed.name));
  const pending = operations.store.get(retry.owner);
  assert.ok(pending?.phase === "failed" && pending.cleanup === "delete");
  state.denyDelete = false;
  await operations.recover();
  assert.ok(!sprites.has(failed.name));
  const done = operations.store.get(retry.owner);
  assert.ok(done?.phase === "failed" && done.cleanup === "none");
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

test("lost replies reuse the same fork with an explicit label or inherited ownership", async t => {
  const { host, build, state, calls, sprites, dir, key } = await fixture(t, true);
  const source = await build();
  assert.ok(sprites.get(source)?.labels.includes("infinite-smoke"));
  const launches = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), { openSeed: seed });
  state.denyLabels = true;
  state.loseForkReply = true;
  const fallback = await launches.launch(request(source));
  assert.equal(fallback.status, "started");
  assert.deepEqual(sprites.get(fallback.name)?.labels, [host.ownerLabel, "infinite-smoke"]);
  assert.equal(calls.filter(call => call.url.endsWith("/fork")).length, 2);
  assert.ok(!calls.some(call => call.method === "PUT" && call.url === "/v1/sprites/" + fallback.name));
  state.denyLabels = false;
  const offset = calls.length;
  const lost = await launches.launch(request(source, "retry"));
  assert.equal(lost.status, "started");
  assert.deepEqual(sprites.get(lost.name)?.labels, [host.ownerLabel, "infinite-member", "infinite-smoke"]);
  assert.equal(calls.slice(offset).filter(call => call.url.endsWith("/fork")).length, 1);
});

test("recovery checks the fork's idle setting again before starting a written service", async t => {
  const { host, build, dir, key, sprites, services, reopen } = await fixture(t);
  const input = request(await build());
  class Crash extends SpriteLaunchStore {
    override save(value: LaunchOperation) {
      super.save(value);
      if (value.phase === "written") throw new Error("interrupted");
    }
  }
  await assert.rejects(new SpriteLaunches(host, new Crash(dir, key), { openSeed: seed }).launch(input), /interrupted/);
  const disk = new SpriteLaunchStore(dir, key);
  const written = disk.get(input.owner);
  assert.ok(written?.phase === "written");
  sprites.get(written.name)!.config = { auto_idle: true };
  const restarted = reopen();
  await new SpriteLaunches(restarted, disk).recover();
  const result = disk.get(input.owner);
  assert.ok(result?.phase === "failed");
  assert.match(result.reason, /auto idle enabled/);
  assert.equal(restarted.ledger.get(written.name)?.state, "retiring");
  assert.equal(services.size, 0);
});

test("a fork that lost its owner label stays tracked and untouched through cleanup", async t => {
  const { host, build, state, calls, sprites, dir, key, api, config, reopen } = await fixture(t);
  const input = request(await build());
  state.onFork = name => { sprites.get(name)!.labels = ["another-owner"]; };
  state.loseForkReply = true;
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
  const service = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), { openSeed: seed });
  const failed = await service.launch(input);
  assert.equal(failed.status, "failed");
  assert.match(failed.reason, /owner label/);
  await new SpriteSweep(config, host.ledger, api, host.ownerLabel).sweep();
  assert.equal(reopen().ledger.get(failed.name)?.state, "retiring");
  assert.deepEqual(sprites.get(failed.name)?.labels, ["another-owner"]);
  assert.ok(!calls.some(call => call.method !== "GET" && call.url.includes(failed.name)));
  assert.ok(warnings.some(args => args.includes(failed.name)));
  publicOnly([warnings, failed]);
});

test("fork retries use one reservation and stop with a safe HTTP diagnostic after persistent failures", async t => {
  const { host, build, state, calls, dir, key } = await fixture(t);
  const source = await build();
  const service = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), { openSeed: seed });
  state.forkErrors = [409, 429];
  const started = await service.launch(request(source));
  assert.equal(started.status, "started");
  state.forkErrors = [503, 503, 503];
  const retry = request(source, "retry");
  const failed = await service.launch(retry);
  assert.equal(failed.status, "failed");
  assert.match(failed.reason, /fork returned HTTP 503/);
  assert.equal(host.ledger.get(failed.name)?.state, "retiring");
  assert.deepEqual(await service.launch(retry), failed);
  const names = calls.filter(call => call.url.endsWith("/fork")).map(call => (call.body as { new_sprite_name: string }).new_sprite_name);
  assert.deepEqual(names, [started.name, started.name, started.name, failed.name, failed.name, failed.name]);
  publicOnly([service.store.all(), failed]);
});

test("a durable failure before started terminates polling and discloses only the fixed diagnostic", async t => {
  const { host, build, state, calls, services, dir, key } = await fixture(t);
  const source = await build();
  const service = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), { openSeed: seed, startedTimeoutMs: 2000 });
  const diagnostics = ["Sandbox lockdown failed", "Provider start failed", hookToken];
  for (const [index, error] of diagnostics.entries()) {
    state.out = "bad line\n" + JSON.stringify({
      k: "x", n: 1, t: 123, code: null, signal: null, lost: false, tailComplete: false, drain: "skipped",
      failed: "start", error,
    }) + "\n";
    const result = await service.launch(request(source, "failure-" + index));
    assert.equal(result.status, "failed");
    assert.equal(result.reason, index === 0 ? "Sandbox lockdown failed" : "Provider start failed");
    assert.equal(host.ledger.get(result.name)?.state, "retiring");
    assert.ok(!services.has(result.name));
  }
  const polls = calls.filter(call => (call.body as { argv?: string[] } | undefined)?.argv?.[0] === "head");
  assert.equal(polls.length, diagnostics.length);
  assert.ok(!calls.some(call => call.url.endsWith("/logs")));
  publicOnly(service.store.all());
});
