import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { KeyedQueue } from "../packages/host/src/keyed-queue.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import type { SpriteSummary, SpritesApi } from "../packages/host/src/sprites/types.js";
import type { Stored } from "../packages/host/src/teams.js";
import { setup } from "./fixtures/sprite-collect.js";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function configIn(root: string) {
  return spritesConfigSchema.parse({
    tokenPath: join(root, "token"), namePrefix: "test-", maxSprites: 8, monthlyBudgetUsd: 12, orphanGraceMinutes: 5,
    pricing: { cpuPerHour: 2, ramPerGibHour: 3, hotStoragePerGibHour: 4, coldStoragePerGibHour: 1 },
  });
}

async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, what);
    await sleep(10);
  }
}

test("a member collect that blocks does not delay deletion of a retired Sprite in the same sweep pass", async t => {
  const { f, run, member, name, sprites, ledger } = setup(t);
  const stored = { run } as Stored;
  const queue = new KeyedQueue();
  const host = {
    records: new Map([[run.id, stored]]), closed: false, commands: new Map(),
    enqueue: <T>(key: string, task: () => Promise<T>) => queue.enqueue(key, task),
    save: () => f.writeTeam(), block: () => f.writeTeam(),
  } as unknown as ConstructorParameters<typeof SpriteMemberWork>[4];
  const work = new SpriteMemberWork(sprites, undefined, undefined, undefined, host);
  const original = sprites.api.getSprite.bind(sprites.api);
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  sprites.api.getSprite = async id => {
    if (id !== name) return original(id);
    entered = true;
    await gate;
    throw new Error("released");
  };
  const collecting = work.collect(stored, member).catch(() => {});
  try {
    await until(() => entered, "the collect never reached its Sprite lookup");
    const retired = ledger.begin({ kind: "team-member", runId: "retired-run", memberId: "retired" }).name;
    ledger.markLive(retired);
    ledger.retire(retired, new Date(Date.now() - 60_000).toISOString());
    const createdAt = new Date().toISOString();
    const remote = new Map<string, SpriteSummary>([
      [name, { name, labels: [sprites.ownerLabel], status: "running", createdAt }],
      [retired, { name: retired, labels: [sprites.ownerLabel], status: "running", createdAt }],
    ]);
    const deleted: string[] = [];
    const api = {
      async listSprites() { return [...remote.values()]; },
      async getSprite(id: string) { return remote.get(id); },
      async deleteSprite(id: string) { deleted.push(id); remote.delete(id); },
    } as unknown as SpritesApi;
    const sweep = new SpriteSweep(configIn(f.config.stateDir), ledger, api, sprites.ownerLabel, Date.now, () => false,
      (n, m) => work.reconcile(n, m));
    let settled = false;
    const pass = sweep.sweep().finally(() => { settled = true; });
    try {
      await until(() => deleted.includes(retired) && ledger.get(retired)?.state === "deleted", "the retired Sprite was not deleted while the collect was blocked");
      assert.equal(settled, false);
    } finally {
      release();
    }
    await pass;
  } finally {
    release();
    await collecting;
  }
});

test("the sweep reconciles at most four member Sprites at once and a second pass waits for them", async t => {
  const root = mkdtempSync(join(tmpdir(), "sprites-sweep-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = new SpriteLedger(root, randomBytes(32), "test-");
  const names = Array.from({ length: 6 }, (_, index) => {
    const record = ledger.begin({ kind: "team-member", runId: `run-${index}`, memberId: "member" });
    ledger.markLive(record.name);
    return record.name;
  });
  const createdAt = new Date().toISOString();
  let lists = 0;
  const api = {
    async listSprites() { lists++; return names.map(name => ({ name, labels: ["owner"], status: "running", createdAt })); },
    async getSprite(name: string) { return { name, labels: ["owner"], status: "running", createdAt }; },
    async deleteSprite() {},
  } as unknown as SpritesApi;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let inFlight = 0, peak = 0;
  const calls: string[] = [];
  const sweep = new SpriteSweep(configIn(root), ledger, api, "owner", Date.now, () => false, async name => {
    calls.push(name);
    peak = Math.max(peak, ++inFlight);
    await gate;
    inFlight--;
  });
  const first = sweep.sweep();
  try {
    await until(() => inFlight === 4, "four member reconciles did not start");
    await sleep(50);
    assert.equal(calls.length, 4);
    await sweep.sweep();
    assert.equal(lists, 1);
  } finally {
    release();
  }
  await first;
  assert.equal(peak, 4);
  assert.deepEqual([...calls].sort(), [...names].sort());
  assert.equal(lists, 1);
});
