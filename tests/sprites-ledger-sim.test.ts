import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SPRITE_HOME } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import type { SpriteOwner, SpriteRecord } from "../packages/host/src/sprites/types.js";
import { writeSealed } from "../packages/host/src/vault.js";

type Invariant = "durable-lifecycle" | "golden-scope" | "write-failure-atomic" | "unreadable-fails-closed" | "check-source";
const DAY = 24 * 60 * 60 * 1000;
const TEST_KEY = Buffer.alloc(32, 9);
const diskFailure = new Error("injected disk failure");

function simulate(t: TestContext, seed: number, mutant?: Invariant): void {
  t.diagnostic(`Sprite ledger seed ${seed}`);
  let rng = seed;
  const pick = (bound: number) => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return Math.floor(rng / 2 ** 32 * bound);
  };
  const root = fs.mkdtempSync(join(tmpdir(), "sprites-ledger-"));
  const file = join(root, "sprites.sealed");
  let now = Date.UTC(2026, 0, 1);
  let step = 0;
  const open = (key = TEST_KEY) => new SpriteLedger(root, key, "sim-", () => now);
  let ledger = open();
  const expected = new Map<string, SpriteRecord>();
  const at = () => new Date(now).toISOString();
  const context = (invariant: Invariant) => `${invariant}, seed ${seed}, step ${step}`;

  const verify = (invariant: Invariant = "durable-lifecycle") => {
    const label = context(invariant);
    assert.deepEqual(new Map(ledger.records().map(record => [record.name, record])), expected, label);
    for (const [name, record] of expected) assert.deepEqual(ledger.get(name), record, label);
    let reopened: SpriteLedger | undefined;
    assert.doesNotThrow(() => { reopened = open(); }, label);
    assert.deepEqual(new Map(reopened!.records().map(record => [record.name, record])), expected, label);
    if (invariant === "check-source") {
      for (const [name, record] of expected) {
        if (record.owner.kind !== "check" || record.source === undefined) continue;
        assert.equal(reopened!.get(name)?.source, record.source, label);
        assert.equal(expected.get(record.source)?.owner.kind, "golden", label);
      }
    }
    step++;
  };

  const pruneModel = () => {
    for (const [name, record] of expected) {
      if (record.deletedAt && now - Date.parse(record.deletedAt) > 40 * DAY) expected.delete(name);
    }
  };

  const begin = (owner: SpriteOwner, kind: string) => {
    const result = ledger.begin(owner);
    assert.match(result.name, new RegExp(`^sim-${kind}-[a-z0-9]+$`), context("durable-lifecycle"));
    assert.ok(result.name.length <= 63 && !expected.has(result.name), context("durable-lifecycle"));
    const record: SpriteRecord = { name: result.name, owner: structuredClone(owner), state: "creating", createdAt: at(), updatedAt: at() };
    assert.deepEqual(result, record, context("durable-lifecycle"));
    expected.set(result.name, record);
    Object.assign(owner, { kind: "golden", key: "changed" });
    Object.assign(result.owner, { kind: "golden", key: "changed" });
    result.state = "deleted";
    pruneModel();
    verify();
    return record;
  };

  const transition = (name: string, operation: "live" | "retire" | "delete", invariant: Invariant = "durable-lifecycle") => {
    const old = expected.get(name);
    const retireAfter = new Date(now + DAY).toISOString();
    switch (operation) {
      case "live":
        if (old?.state === "creating" || old?.state === "live") {
          ledger.markLive(name);
          if (old.state === "creating") expected.set(name, { ...old, state: "live", updatedAt: at() });
        } else {
          assert.throws(() => ledger.markLive(name), /no longer pending/, context("durable-lifecycle"));
        }
        break;
      case "retire":
        ledger.retire(name, retireAfter);
        if (old?.state === "creating" || old?.state === "live") {
          expected.set(name, { ...old, state: "retiring", retireAfter, updatedAt: at() });
        }
        break;
      case "delete":
        ledger.markDeleted(name);
        if (old && old.state !== "deleted") expected.set(name, { ...old, state: "deleted", updatedAt: at(), deletedAt: at() });
        break;
    }
    pruneModel();
    verify(invariant);
  };

  const patchRename = (replacement: typeof fs.renameSync, operation: () => void) => {
    const patch = t.mock.method(fs, "renameSync", replacement);
    syncBuiltinESMExports();
    try { operation(); } finally { patch.mock.restore(); syncBuiltinESMExports(); }
  };

  try {
    let first: SpriteRecord | undefined;
    const createFirst = () => { first = begin({ kind: "check", checkId: `check-${seed}` }, "c"); };
    if (mutant === "durable-lifecycle") patchRename(() => {}, createFirst);
    else createFirst();
    const name = first!.name;
    const beforeFault = fs.readFileSync(file);
    now += pick(60000) + 1;
    patchRename(() => {
      if (mutant === "write-failure-atomic") fs.rmSync(file);
      throw diskFailure;
    }, () => assert.throws(() => ledger.markLive(name), error => error === diskFailure));
    verify("write-failure-atomic");
    assert.deepEqual(fs.readFileSync(file), beforeFault, context("write-failure-atomic"));

    const sync = fs.fsyncSync;
    const directoryFault = t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fs.fstatSync(fd).isDirectory()) throw diskFailure;
      sync(fd);
    });
    syncBuiltinESMExports();
    try {
      const live: SpriteRecord = { ...first!, state: "live", updatedAt: at() };
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.throws(() => ledger.markLive(name), error => error instanceof Error && error.cause === diskFailure);
        expected.set(name, live);
        verify("write-failure-atomic");
        now++;
      }
    } finally {
      directoryFault.mock.restore();
      syncBuiltinESMExports();
    }
    transition(name, "live");
    transition(name, "retire");
    now++;
    transition(name, "retire");
    transition(name, "live");
    transition(name, "delete");
    now += 39 * DAY;
    transition(name, "delete");
    now += 2 * DAY;
    transition(name, "live");
    assert.equal(ledger.get(name), undefined, context("durable-lifecycle"));

    const names = [name];
    const operations = ["live", "retire", "delete"] as const;
    for (let i = 0; i < 24; i++) {
      now += pick(DAY);
      switch (pick(6)) {
        case 0: names.push(begin({ kind: "team-member", runId: `run-${seed}`, memberId: `member-${i}` }, "m").name); break;
        case 1: names.push(begin({ kind: "golden", key: `image-${i}` }, "g").name); break;
        case 2: ledger = open(); verify(); break;
        case 3: {
          const record = ledger.get(names[pick(names.length)]);
          if (record) Object.assign(record.owner, { kind: "golden", key: "changed" });
          for (const record of ledger.records()) record.state = "deleted";
          verify();
          break;
        }
        default: transition(names[pick(names.length)], operations[pick(operations.length)]);
      }
    }

    const image = {
      commit: "a".repeat(40), checkpoint: "golden-" + "0".repeat(16),
      user: { uid: 1201, gid: 1202, home: SPRITE_HOME, name: "agent" },
    } as const;
    const legacy = begin({ kind: "golden", key: "legacy" }, "g");
    legacy.state = "live";
    legacy.golden = image;
    writeSealed(file, TEST_KEY, "sprites", { version: 1, records: [...expected.values()] });
    ledger = open();
    verify("golden-scope");

    const reserve = (projectId: string, setup = "a", runtime = "c") => ({
      record: begin({ kind: "golden", key: "build-" + step }, "g"),
      identity: { projectId, setupHash: setup.repeat(64), runtimeDigest: runtime.repeat(64), recipeVersion: 5 },
    });
    const activate = ({ record, identity }: ReturnType<typeof reserve>, replaced: SpriteRecord[], superseded = false) => {
      now += pick(60000) + 1;
      ledger.activateGolden(record.name, { ...image, identity });
      record.state = "live";
      record.updatedAt = at();
      record.golden = { ...image, identity, superseded };
      for (const older of replaced) {
        older.updatedAt = at();
        older.golden = { ...older.golden!, superseded: true };
      }
      verify("golden-scope");
    };
    const firstProject = reserve("one");
    activate(firstProject, [legacy]);
    const otherProject = reserve("two");
    activate(otherProject, []);
    if (mutant === "golden-scope") {
      const records = ledger.records();
      records.find(row => row.name === firstProject.record.name)!.golden!.superseded = true;
      writeSealed(file, TEST_KEY, "sprites", { version: 1, records });
      verify("golden-scope");
    }
    const otherSetup = reserve("one", "b");
    activate(otherSetup, []);
    const slower = reserve("one");
    const newer = reserve("one");
    ledger = open();
    patchRename(() => { throw diskFailure; }, () =>
      assert.throws(() => ledger.activateGolden(newer.record.name, { ...image, identity: newer.identity }), error => error === diskFailure));
    verify("write-failure-atomic");
    activate(newer, [firstProject.record]);
    ledger = open();
    activate(slower, [], true);
    const three = reserve("three", "a", "d");
    activate(three, [newer.record, otherProject.record, otherSetup.record]);

    const check = begin({ kind: "check", checkId: `check-${seed}`, runId: `run-${seed}` }, "c");
    const pending = begin({ kind: "golden", key: "check-pending" }, "g");
    const refused = (name: string, source: string) => {
      const before = fs.readFileSync(file);
      assert.throws(() => ledger.bindSource(name, source), /no live golden source/, context("check-source"));
      assert.deepEqual(fs.readFileSync(file), before, context("check-source"));
      verify("check-source");
    };
    refused(check.name, "sim-missing");
    refused(check.name, check.name);
    refused(check.name, pending.name);
    ledger.bindSource(check.name, three.record.name);
    expected.set(check.name, { ...expected.get(check.name)!, source: three.record.name });
    if (mutant === "check-source") {
      writeSealed(file, TEST_KEY, "sprites", {
        version: 1,
        records: ledger.records().map(record => record.name === check.name ? { ...record, source: undefined } : record),
      });
    }
    verify("check-source");

    const stale = begin({ kind: "check", checkId: `stale-${seed}` }, "c");
    transition(stale.name, "live", "check-source");
    refused(stale.name, three.record.name);

    now += pick(DAY);
    transition(check.name, "live", "check-source");
    now += pick(DAY);
    transition(check.name, "retire", "check-source");
    now += pick(DAY);
    transition(check.name, "delete", "check-source");

    const good = fs.readFileSync(file);
    const faults = [
      () => fs.writeFileSync(file, "unreadable"),
      () => writeSealed(file, TEST_KEY, "sprites", { version: 1, records: [null] }),
      () => fs.truncateSync(file, 4 * 1024 * 1024),
      () => {},
    ];
    for (const [i, inject] of faults.entries()) {
      inject();
      const beforeOpen = fs.readFileSync(file);
      const key = i === 3 ? Buffer.alloc(32, 6) : TEST_KEY;
      assert.throws(() => {
        try { open(key); } catch (error) {
          if (mutant !== "unreadable-fails-closed") throw error;
          fs.rmSync(file);
          open(key);
        }
      }, /Sprite ledger is unreadable/, context("unreadable-fails-closed"));
      assert.deepEqual(fs.readFileSync(file), beforeOpen, context("unreadable-fails-closed"));
      fs.writeFileSync(file, good);
      verify();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Sprite ledger simulates persisted lifecycle, interrupted writes and unreadable state", t => {
  const singleSeed = process.env.SPRITES_LEDGER_SIM_SEED;
  const seeds = singleSeed === undefined ? [1, 7, 41, 577] : [Number(singleSeed)];
  assert.ok(seeds.every(Number.isSafeInteger), "SPRITES_LEDGER_SIM_SEED must be an integer");
  for (const seed of seeds) simulate(t, seed);
});

test("Sprite ledger simulator rejects a mutation of each invariant", t => {
  for (const invariant of ["durable-lifecycle", "golden-scope", "write-failure-atomic", "unreadable-fails-closed", "check-source"] as const) {
    assert.throws(() => simulate(t, 1, invariant), { name: "AssertionError", message: new RegExp(invariant) });
  }
});
