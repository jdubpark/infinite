import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { spriteCensus } from "../packages/host/src/process-census.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { assertHostRuntime, liveSessions } from "../packages/host/src/sprites/member-liveness.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { confirmDeadTeamRuntime } from "../packages/host/src/team-retirement.js";
import type { WorkerState } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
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
