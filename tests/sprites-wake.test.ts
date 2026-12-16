import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { encodeLine } from "../packages/host/src/sprites/link-protocol.js";
import { LockdownStops } from "../packages/host/src/sprites/lockdown-stops.js";
import { SpritePty } from "../packages/host/src/sprites/member-pty.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { prepareMemberScratch, TeamError } from "../packages/host/src/team-workspace.js";
import type { Stored } from "../packages/host/src/teams.js";
import { setup } from "./fixtures/sprite-collect.js";
import { launcherFixture } from "./fixtures/sprite-launcher.js";

test("a cold collect locks down before reading the manifest, streaming the bundle and reading scratch", async t => {
  const s = setup(t);
  const { member, work, run, name, api, commands } = s;
  member.status = "stopped";
  member.scratchDirectory = prepareMemberScratch(run.workspace, member.memberId);
  writeFileSync(join(s.guest, "tracked"), "pending");
  await work.pause(s, member);
  assert.equal((await api.getSprite(name))?.status, "cold");
  await work.collect(s, member);
  assert.deepEqual(commands.map(command => command.user), ["root", "agent", "root", "agent", "root", "agent"]);
  assert.ok(commands[3].argv.includes("bundle"));
  assert.ok(commands[5].argv.includes(member.sprite!.scratch));
  assert.ok(member.sprite?.collected);
});

for (const [step, index] of [["manifest", 1], ["bundle", 2], ["scratch", 3]] as const)
  test(`a failed ${step} lockdown refuses the exec, records the failure and stops the Sprite cold`, async t => {
    const s = setup(t);
    const { member, run, api, name, work, commands } = s;
    member.status = "stopped";
    member.scratchDirectory = prepareMemberScratch(run.workspace, member.memberId);
    writeFileSync(join(s.guest, "tracked"), "pending");
    await work.pause(s, member);
    s.faults.failLockdownAt = index;
    await assert.rejects(work.collect(s, member), error =>
      error instanceof TeamError && error.code === "sprite-lockdown-failed" && /lockdown failed/.test(error.message));
    assert.equal(commands.filter(command => command.user === "agent").length, index - 1);
    assert.equal(commands.at(-1)?.user, "root");
    assert.equal((await api.getSprite(name))?.status, "cold");
    assert.equal(member.sprite?.collected, undefined);
    assert.equal(s.ledger.get(name)?.state, "live");
    assert.ok(run.events.some(event => event.text.includes("lockdown failed")));
  });

test("a stop failure blocks further collects until the host confirms a cold stop", async t => {
  const s = setup(t);
  const { f, run, member, name, commands, faults } = s;
  const lockdownStops = new LockdownStops(f.config.stateDir, f.key);
  const sprites = { ...s.sprites, lockdownStops };
  const work = new SpriteMemberWork(sprites);
  faults.failLockdownAt = 1;
  faults.stopUnavailable = true;
  await assert.rejects(work.collect(s, member), { code: "sprite-lockdown-failed" });
  assert.ok(lockdownStops.pending(name));
  await assert.rejects(work.collect(s, member), { code: "sprite-lockdown-failed" });
  assert.deepEqual(commands.map(command => command.user), ["root"]);
  assert.equal(run.events.filter(event => event.text.includes("lockdown failed")).length, 1);
  f.writeTeam();
  faults.stopUnavailable = false;
  const runtime = sprites as unknown as SpritesService;
  const teams = f.openTeam({ sprites: runtime });
  try {
    lockdownStops.start(runtime.stopForLockdown!);
    await setImmediate();
    assert.equal(lockdownStops.pending(name), false);
    assert.equal((await s.api.getSprite(name))?.status, "cold");
  } finally {
    lockdownStops.close();
    await teams.close();
  }
});

test("a failed recheck before the first seed command retires the fork and records the refusal", async t => {
  const { f, launch, stored, member } = await launcherFixture(t);
  const before = f.commands.length;
  f.state.execExit = command => command.env?.INFINITE_SPRITE_RECHECK === "1" ? 5 : 0;
  await assert.rejects(launch(), error => error instanceof TeamError && /lockdown failed with exit status 5/.test(error.message));
  const commands = f.commands.slice(before);
  assert.ok(commands.some(command => command.argv.includes("open")));
  assert.ok(commands.every(command => command.user === "root"));
  assert.equal(commands.at(-1)?.argv.at(-1), "fork");
  assert.equal(f.host.ledger.get(member.sprite!.name!)?.state, "retiring");
  assert.ok(stored.run.events.some(event => event.text.includes("lockdown failed during launch")));
});

test("a resumed attach locks down first and a failed wake sends only a stop request to the host", { timeout: 10000 }, async t => {
  const { api, run, name, member, f, commands, faults, sprites } = setup(t);
  const order: string[] = [];
  const endpoint = new URL(f.config.origin);
  const server = createServer(async (req, res) => {
    const input = JSON.parse(await text(req));
    order.push((await api.getSprite(name))!.status + " " + input.user);
    const result = await api.exec(name, input);
    res.end(JSON.stringify({ type: "exec", exit_status: result.exitStatus }) + "\n");
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, req) => {
    const params = new URL(req.url!, endpoint).searchParams;
    assert.equal(params.get("user"), "root");
    assert.ok(params.getAll("cmd").includes("attach"));
    order.push("attach");
    socket.send(JSON.stringify({ type: "session_info", session_id: "link", tty: false }));
    socket.once("message", () => {
      const welcome = encodeLine({ hello: { v: 2, lastApplied: 0, pending: [] } });
      socket.send(Buffer.concat([Buffer.from([1]), Buffer.from(welcome)]));
    });
  });
  server.listen(0, endpoint.hostname);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  endpoint.port = String(address.port);
  let resume!: () => void, refused!: () => void;
  const up = () => new Promise<void>(resolve => { resume = resolve; });
  const initial = up();
  const down = new Promise<void>(resolve => { refused = resolve; });
  const source = { stateDir: f.config.stateDir, key: f.key, memberId: member.memberId };
  const pty = new SpritePty({
    name, dir: "/var/lib/infinite-runner/" + member.memberId, epoch: 1, token: randomUUID(),
    apiUrl: endpoint.origin, apiVersion: "2026-12-01",
  }, { url: "", token: randomUUID(), teamRunId: run.id, channelRun: () => 1 }, {
    started() {}, async flush() {}, checkpoint() {}, link() {}, connected(online) { if (online) resume(); }, missing: refused,
  }, source);
  t.after(() => {
    pty.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
  });
  const stop = async () => {
    await api.stopSprite(name, { cold: true });
    for (const socket of sockets.clients) socket.terminate();
  };
  await initial;
  const resumed = up();
  await stop();
  await resumed;
  faults.failLockdownAt = 3;
  await stop();
  await down;
  assert.deepEqual(order, ["running root", "attach", "cold root", "attach", "cold root"]);
  assert.ok(commands.every(command => command.user === "root"));
  assert.throws(() => pty.write("input"), /closed/);
  const lockdownStops = new LockdownStops(source.stateDir, source.key);
  assert.ok(lockdownStops.pending(name));
  f.writeTeam();
  const service = { ...sprites, lockdownStops } as unknown as SpritesService;
  const teams = f.openTeam({ sprites: service });
  try {
    lockdownStops.start(service.stopForLockdown!);
    await setImmediate();
    assert.equal(lockdownStops.pending(name), false);
    assert.equal((await api.getSprite(name))?.status, "cold");
    const saved = f.readRecord<Stored>("team", run.id);
    assert.ok(saved.run.events.some(event => event.text.includes("lockdown failed")));
  } finally {
    lockdownStops.close();
    await teams.close();
  }
});
