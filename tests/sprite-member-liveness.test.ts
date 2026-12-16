import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { Manager } from "../packages/host/src/manager.js";
import { spriteCensus } from "../packages/host/src/process-census.js";
import { spriteRuntimeName } from "../packages/host/src/sprites/codex-member.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { assertHostRuntime, liveSessions, sessionSlotCount } from "../packages/host/src/sprites/member-liveness.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { confirmDeadTeamRuntime } from "../packages/host/src/team-retirement.js";
import { sessionRuntimeSchema, type WorkerState } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { config, launcherFixture, projectId } from "./fixtures/sprite-launcher.js";
import { fixture } from "./sprite-launch-fake.js";

async function member(t: TestContext) {
  const { dir, key, host } = await fixture(t);
  const team = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "reviewer" as const };
  const { name } = host.ledger.begin({ kind: "team-member", runId: team.runId, memberId: team.memberId });
  const runtime = {
    id: randomUUID(), location: "cloud", transport: "sprite", sprite: { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH },
  } as const;
  const state: WorkerState = {
    status: "unavailable", runtime, workerPid: process.pid, seq: 15, screen: "",
    attention: initialAttention(new Date().toISOString(), false),
  };
  return { dir, key, host, team, name, runtime, state };
}

test("A recovered Sprite holds one slot before its session exists and can claim that slot on attach", async t => {
  const { f, state, member, launch } = await launcherFixture(t);
  state.failCreate = true;
  await assert.rejects(launch(), /API restart/);
  const sprites = f.reopen() as SpritesService;
  const owner = { kind: "team-member", runId: member.runId, memberId: member.memberId } as const;
  const manager = new Manager({ ...config, stateDir: f.dir, runDir: f.dir, maxSessions: 1 }, f.key, undefined, { sprites });
  await assert.rejects(manager.withSpriteSlot("other", async () => assert.fail("extra fork"),
    { ...owner, runId: randomUUID() }), /configured session limit/);
  await manager.withSpriteSlot(member.sessionId, async () => {
    await assert.rejects(manager.withSpriteSlot("other", async () => assert.fail("extra fork")), /configured session limit/);
    manager.config.maxSessions = 2;
    assert.equal(await manager.withSpriteSlot("other", async () => "started"), "started");
  }, owner);
});

test("Host session admission counts unavailable Sprites from local state without calling the API", async t => {
  const { dir, key, host, team, name, runtime, state } = await member(t);
  host.ledger.markLive(name);
  let now = Date.now();
  const ledger = new SpriteLedger(dir, key, "test-", () => now);
  const manager = new Manager({ ...config, agents: {}, stateDir: dir, runDir: dir, maxSessions: 1 }, key, undefined,
    { sprites: { ...host, ledger } as SpritesService });
  const id = randomUUID();
  const session = { id, runtime, team, projectId, cwd: dir, title: "Review", provider: "claude", createdAt: new Date().toISOString(),
    status: "running", contextVersion: 1, context: "", initialPrompt: "" };
  writeSealed(join(dir, "sessions", id, "status.sealed"), key, id + ":status", state);
  let probes = 0;
  host.api.getSprite = async () => { probes++; throw new Error("offline"); };
  const create = () => manager.create({ requestId: randomUUID(), projectId, provider: "claude", title: "Session", prompt: "" });
  await assert.rejects(create(), /configured session limit/);
  writeSealed(join(dir, "sessions", id, "meta.sealed"), key, id + ":meta", { session, fingerprint: randomUUID() });
  await assert.rejects(create(), /configured session limit/);
  assert.equal(probes, 0);
  ledger.markDeleted(name);
  assert.equal(await manager.withSpriteSlot("new", async () => "admitted"), "admitted");
  now += 41 * 24 * 60 * 60 * 1000;
  ledger.markDeleted(name);
  assert.equal(ledger.get(name), undefined);
  assert.equal(await manager.withSpriteSlot("new", async () => "admitted"), "admitted");
  assert.equal(probes, 0);
});

test("Only a missing Sprite with a matching settled reservation releases its session slot", async t => {
  const { host, team, name, runtime, state } = await member(t);
  const rows = [{ ...state, team }];
  assert.equal(await spriteCensus(runtime, host, team), "unknown");
  host.ledger.markLive(name);
  assert.equal(await spriteCensus(runtime, host, { ...team, memberId: randomUUID() }), "unknown");
  assert.equal(await spriteCensus(runtime, undefined, team), "unknown");
  assert.equal(await spriteCensus(runtime, {
    ledger: host.ledger, api: { getSprite: async () => { throw new Error("connection lost"); } },
  }, team), "unknown");
  await host.api.createSprite({ name, labels: [host.ownerLabel] });
  await host.api.stopSprite(name, { cold: true });
  assert.deepEqual(await liveSessions(rows, host, false), rows);
  await assert.rejects(assertHostRuntime({ runtime, team }, host), { code: "runtime-not-retirable", message: /unknown/ });
  host.ledger.retire(name, new Date().toISOString());
  assert.equal(await spriteCensus(runtime, host, team), "unknown");
  await host.api.deleteSprite(name);
  assert.deepEqual(await liveSessions(rows, host), []);
});

test("An unavailable Sprite member needs proof of loss before the host seals an incomplete exit", async t => {
  const { dir, key, host, team, name, runtime, state } = await member(t);
  await host.api.createSprite({ name, labels: [host.ownerLabel] });
  host.ledger.markLive(name);
  const sessionId = randomUUID();
  const file = join(dir, "sessions", sessionId, "status.sealed");
  const scope = `${sessionId}:status`;
  const read = () => unseal<WorkerState>(key, scope, readFileSync(file, "utf8"));
  writeSealed(file, key, scope, { ...state, status: "running" });
  let inventories = 0;
  const options = {
    stateDir: dir, socketTarget: join(dir, "run"), key, sessionId, session: { runtime, team }, state, sprites: host,
    inventory: async () => { inventories++; return []; },
    probeAlive: async () => false,
  };
  assert.equal(await confirmDeadTeamRuntime(options), undefined);
  assert.equal(await confirmDeadTeamRuntime({ ...options, session: undefined, state: { ...state, runtime: undefined } }), undefined);
  assert.equal(read().status, "running");
  await host.api.deleteSprite(name);
  assert.equal(await confirmDeadTeamRuntime({ ...options, probeAlive: async () => true }), undefined);
  assert.equal(await confirmDeadTeamRuntime({ ...options, probeAlive: async () => {
    writeSealed(file, key, scope, { ...state, seq: 16 });
    return false;
  } }), undefined);
  assert.equal(read().seq, 16);
  const exited = await confirmDeadTeamRuntime(options);
  assert.equal(inventories, 0);
  assert.equal(exited?.status, "exited");
  assert.equal(exited?.exitCode, 1);
  assert.equal(exited?.outputTailIncomplete, true);
  assert.equal(exited?.seq, 16);
  const persisted = read();
  assert.equal(persisted.status, "exited");
  assert.equal(persisted.attention.state, "exited");
  assert.equal(persisted.outputTailIncomplete, true);
  assert.deepEqual(persisted.runtime, runtime);
});

test("A checkpoint succeeds on the platform's info-then-complete stream", async t => {
  const { host, name } = await member(t);
  await host.api.createSprite({ name, labels: [host.ownerLabel] });
  await host.api.checkpoint(name, "infinite-final");
  assert.deepEqual((await host.api.listCheckpoints(name)).map(item => item.id), ["infinite-final"]);
});

const slotStatuses = ["running", "unavailable", "exited"] as const;
const slotRecords = ["live", "retiring", "missing"] as const;
const slotExpected: Record<typeof slotStatuses[number], Record<typeof slotRecords[number], number>> = {
  running: { live: 1, retiring: 1, missing: 0 },
  unavailable: { live: 1, retiring: 0, missing: 0 },
  exited: { live: 0, retiring: 0, missing: 0 },
};

test("A Codex member with a Sprite counts the same session slots as a Sprite transport member", () => {
  const runId = randomUUID(), memberId = randomUUID(), name = "infinite-m-0123456789abcdef0123456789abcdef";
  const placement = { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  const team = { runId, memberId, revision: 1, role: "implementer" as const };
  const transport = { id: randomUUID(), location: "cloud", transport: "sprite", sprite: placement } as const;
  const codex = { id: randomUUID(), location: "cloud", transport: "pty", sprite: placement } as const;
  const base = { id: randomUUID(), team, seq: 1, screen: "", attention: initialAttention(new Date().toISOString(), false) };
  for (const status of slotStatuses) {
    for (const kind of slotRecords) {
      const record = kind === "missing" ? undefined : { name, state: kind, owner: { kind: "team-member", runId, memberId } };
      const ledger = { get: () => record, records: () => record ? [record] : [] } as never;
      const count = (runtime: WorkerState["runtime"]) =>
        sessionSlotCount([{ ...base, status, runtime }], [], new Map(), { ledger });
      assert.equal(count(codex), count(transport), status + " with a " + kind + " record");
      assert.equal(count(codex), slotExpected[status][kind], status + " with a " + kind + " record");
    }
  }
});

test("A Sprite placement on a pty runtime needs a cloud runtime without a native UI", () => {
  const placement = { name: "infinite-m-0123456789abcdef0123456789abcdef", cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  const codex = { id: randomUUID(), location: "cloud", transport: "pty", sprite: placement } as const;
  assert.equal(sessionRuntimeSchema.safeParse(codex).success, true);
  assert.equal(sessionRuntimeSchema.safeParse({ ...codex, nativeUi: "codex" }).success, false);
  assert.equal(sessionRuntimeSchema.safeParse({ ...codex, location: "local" }).success, false);
  assert.equal(sessionRuntimeSchema.safeParse({ ...codex, sprite: { ...placement, token: "x" } }).success, false);
  assert.equal(sessionRuntimeSchema.safeParse({ id: randomUUID(), location: "local", transport: "pty" }).success, true);
  assert.equal(spriteRuntimeName(codex), placement.name);
  assert.equal(spriteRuntimeName({ ...codex, transport: "sprite" }), placement.name);
  assert.equal(spriteRuntimeName({ id: randomUUID(), location: "local", transport: "pty" }), undefined);
  assert.equal(spriteRuntimeName(undefined), undefined);
});
