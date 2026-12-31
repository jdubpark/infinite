import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { PushStore, type PushDevice, type PushTarget } from "../packages/host/src/push.js";
import { unsealWith, writeSealed } from "../packages/host/src/vault.js";

const DEFAULT_SEEDS = 4;
const STEPS = 2_000;
const ONLY = process.env.PUSH_SIM_SEED;
const COUNT = Number(process.env.PUSH_SIM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.PUSH_SIM_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "PUSH_SIM_SEED, PUSH_SIM_SEEDS and PUSH_SIM_BASE take integers");

const DAY = 86_400_000;
const LIFETIME_DAYS = 90;
const LIFETIME = LIFETIME_DAYS * DAY;
const DEVICES = ["device-0", "device-1", "device-2"];
const TOKENS = ["ExponentPushToken[sim-token-0]", "ExponentPushToken[sim-token-1]", "ExponentPushToken[sim-token-2]", "ExponentPushToken[sim-token-3]"];
const FILE = "push-devices.sealed";

type Platform = "android" | "ios";
type LegacyRow = { deviceId: string; token: string; platform: Platform; addedAt: string };
type RawRow = Record<string, unknown>;
type Store = {
  list(): PushDevice[];
  targets(): PushTarget[];
  add(deviceId: string, token: string, platform: Platform): PushDevice;
  removeIfExact(target: PushTarget): boolean;
  removeForDevice(deviceId: string, token: string): boolean;
  retainDevices(deviceIds: ReadonlySet<string>): number;
  migrate(): boolean;
};
type Disk = { dir: string; key: Buffer; now: () => number };
type Factory = (disk: Disk) => Store;
type ModelRow = { deviceId: string; token: string; generation: number; expiresAt: number };

function parseV1(value: unknown): LegacyRow[] {
  if (!Array.isArray(value)) throw new Error("Invalid push device store");
  return value.map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid push device store");
    const { deviceId, token, platform, addedAt } = item as Record<string, unknown>;
    if (typeof deviceId !== "string" || typeof token !== "string" || (platform !== "android" && platform !== "ios") || typeof addedAt !== "string") {
      throw new Error("Invalid push device store");
    }
    return { deviceId, token, platform, addedAt };
  });
}

const readRaw = (disk: Disk): RawRow[] =>
  existsSync(join(disk.dir, FILE)) ? unsealWith(disk.key, "push-devices", readFileSync(join(disk.dir, FILE), "utf8"), (value) => value as RawRow[]) : [];
const readV1 = (disk: Disk): LegacyRow[] =>
  existsSync(join(disk.dir, FILE)) ? unsealWith(disk.key, "push-devices", readFileSync(join(disk.dir, FILE), "utf8"), parseV1) : [];
const rewrite = (disk: Disk, rows: readonly unknown[]) => writeSealed(join(disk.dir, FILE), disk.key, "push-devices", rows);
const tuple = (row: PushTarget) => `${row.deviceId}|${row.token}|${row.generation}`;

const realStore: Factory = (disk) => new PushStore(disk.dir, disk.key, { lifetimeDays: LIFETIME_DAYS, now: disk.now });

function rand(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function expectedAfterMigration(rows: readonly LegacyRow[]): LegacyRow[] {
  const lastBy = (input: readonly LegacyRow[], key: "deviceId" | "token") => {
    const last = new Map<string, number>();
    input.forEach((row, index) => last.set(row[key], index));
    return input.filter((row, index) => last.get(row[key]) === index);
  };
  return lastBy(lastBy(rows, "deviceId"), "token");
}

function simulate(factory: Factory, seed: number, counts: Map<string, number>) {
  const r = rand(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
  const dir = mkdtempSync(join(tmpdir(), "inf-push-sim-"));
  let clock = Date.parse("2026-12-01T00:00:00.000Z");
  const disk: Disk = { dir, key: createHash("sha256").update(`push-sim:${seed}`).digest(), now: () => clock };
  let store = factory(disk);
  let model: ModelRow[] = [];
  let snapshots: { step: number; targets: PushTarget[] }[] = [];
  const issuedAt = new Map<number, number>();
  let issuedMax = 0;
  let step = 0;
  let op = "start";
  const fail = (invariant: string, detail: string): never =>
    assert.fail(`${invariant}: ${detail} at seed ${seed} step ${step} (${op}); reproduce with PUSH_SIM_SEED=${seed}`);
  const persistedMax = () => Math.max(0, ...readRaw(disk).map((row) => (typeof row.generation === "number" ? row.generation : 0)));
  const check = () => {
    const raw = readRaw(disk);
    const distinct = (field: string) => new Set(raw.map((row) => row[field])).size === raw.length;
    if (!distinct("deviceId")) fail("P1", `two stored rows share a device: ${JSON.stringify(raw)}`);
    if (!distinct("token")) fail("P2", `two stored rows share a token: ${JSON.stringify(raw)}`);
    if (!distinct("generation")) fail("P3", `two stored rows share a generation: ${JSON.stringify(raw)}`);
    const list = store.list();
    const targets = store.targets();
    for (const target of targets) {
      const row = list.find((item) => tuple(item) === tuple(target));
      if (!row || Date.parse(row.expiresAt) <= clock) fail("P5", `targets() returned ${tuple(target)} which is expired or not stored`);
    }
    const expected = model.filter((row) => row.expiresAt > clock).map(tuple).sort();
    const actual = targets.map(tuple).sort();
    if (JSON.stringify(expected) !== JSON.stringify(actual)) fail("P6", `targets ${JSON.stringify(actual)} differ from model ${JSON.stringify(expected)}`);
    try { readV1(disk); } catch (error) { fail("P7", `the v1 parser rejected the file (${(error as Error).message})`); }
  };
  const add = (deviceId: string, token: string, platform: Platform) => {
    const row = store.add(deviceId, token, platform);
    if (row.generation <= issuedMax) fail("P3", `add issued generation ${row.generation} after ${issuedMax}`);
    issuedMax = row.generation;
    issuedAt.set(row.generation, step);
    model = model.filter((item) => item.deviceId !== deviceId && item.token !== token);
    model.push({ deviceId, token, generation: row.generation, expiresAt: clock + LIFETIME });
  };
  try {
    for (step = 1; step <= STEPS; step += 1) {
      const roll = r();
      if (roll < 0.3) {
        op = "add";
        add(pick(DEVICES), pick(TOKENS), pick(["android", "ios"] as const));
      } else if (roll < 0.45) {
        op = "snapshot";
        if (snapshots.length < 3) snapshots.push({ step, targets: store.targets() });
      } else if (roll < 0.6) {
        op = "resolve";
        if (snapshots.length) {
          const [snapshot] = snapshots.splice(Math.floor(r() * snapshots.length), 1);
          for (const target of snapshot!.targets) {
            if (r() < 0.5) continue;
            const before = store.list();
            store.removeIfExact(target);
            const after = new Set(store.list().map(tuple));
            for (const row of before) {
              if (after.has(tuple(row)) || Date.parse(row.expiresAt) <= clock) continue;
              if ((issuedAt.get(row.generation) ?? 0) > snapshot!.step) fail("P4", `a failure for ${tuple(target)} from step ${snapshot!.step} removed ${tuple(row)} issued at step ${issuedAt.get(row.generation)}`);
            }
            model = model.filter((row) => tuple(row) !== tuple(target));
          }
        }
      } else if (roll < 0.7) {
        op = "unregister";
        const deviceId = pick(DEVICES);
        const token = pick(TOKENS);
        store.removeForDevice(deviceId, token);
        model = model.filter((row) => !(row.deviceId === deviceId && row.token === token));
      } else if (roll < 0.74) {
        op = "revoke";
        const revoked = pick(DEVICES);
        store.retainDevices(new Set(DEVICES.filter((deviceId) => deviceId !== revoked)));
        model = model.filter((row) => row.deviceId !== revoked);
      } else if (roll < 0.88) {
        op = "advance";
        clock += Math.floor(r() * 41) * DAY + Math.floor(r() * DAY);
      } else if (roll < 0.94) {
        op = "restart";
        store = factory(disk);
        snapshots = [];
        issuedMax = persistedMax();
      } else {
        op = "downgradeWrite";
        const rows = readV1(disk);
        const extra = Math.floor(r() * 3);
        for (let index = 0; index < extra; index += 1) {
          const deviceId = pick(DEVICES);
          const token = pick(TOKENS);
          const kept = rows.filter((row) => row.token !== token);
          kept.push({ deviceId, token, platform: pick(["android", "ios"] as const), addedAt: new Date(clock).toISOString() });
          rows.splice(0, rows.length, ...kept);
        }
        rewrite(disk, rows);
        snapshots = [];
        issuedMax = 0;
        store = factory(disk);
        store.migrate();
        const migrated = store.list();
        for (const row of migrated) {
          if (Date.parse(row.expiresAt) !== clock + LIFETIME) fail("P8", `migrated row ${tuple(row)} expires at ${row.expiresAt}, expected ${new Date(clock + LIFETIME).toISOString()}`);
          issuedAt.set(row.generation, step);
          issuedMax = Math.max(issuedMax, row.generation);
        }
        model = expectedAfterMigration(rows).map((row) => {
          const stored = migrated.find((item) => item.deviceId === row.deviceId && item.token === row.token);
          return { deviceId: row.deviceId, token: row.token, generation: stored?.generation ?? -1, expiresAt: clock + LIFETIME };
        });
      }
      counts.set(op, (counts.get(op) ?? 0) + 1);
      check();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(factory: Factory, seeds: readonly number[]) {
  const counts = new Map<string, number>();
  for (const seed of seeds) simulate(factory, seed, counts);
  return counts;
}

function wrap(disk: Disk, overrides: (real: Store) => Partial<Store>): Store {
  const real = realStore(disk);
  const changed = overrides(real);
  return {
    list: () => real.list(),
    targets: () => real.targets(),
    add: (deviceId, token, platform) => real.add(deviceId, token, platform),
    removeIfExact: (target) => real.removeIfExact(target),
    removeForDevice: (deviceId, token) => real.removeForDevice(deviceId, token),
    retainDevices: (deviceIds) => real.retainDevices(deviceIds),
    migrate: () => real.migrate(),
    ...changed,
  };
}

const withGeneration = (disk: Disk, real: Store, row: PushDevice, generation: number): PushDevice => {
  rewrite(disk, real.list().map((item) => (tuple(item) === tuple(row) ? { ...item, generation } : item)));
  return { ...row, generation };
};

const mutants: { id: string; invariant: RegExp; factory: Factory }[] = [
  {
    id: "M1 removeIfExact matches on token only",
    invariant: /^P4:/,
    factory: (disk) => wrap(disk, (real) => ({
      removeIfExact: (target) => {
        const row = real.list().find((item) => item.token === target.token);
        return row ? real.removeIfExact(row) : false;
      },
    })),
  },
  {
    id: "M2 add keeps other rows of the same device",
    invariant: /^P1:/,
    factory: (disk) => wrap(disk, (real) => ({
      add: (deviceId, token, platform) => {
        const others = real.list().filter((item) => item.deviceId === deviceId && item.token !== token);
        const row = real.add(deviceId, token, platform);
        rewrite(disk, [...others, ...real.list()]);
        return row;
      },
    })),
  },
  {
    id: "M3 add keeps the old generation when device and token match",
    invariant: /^P[34]:/,
    factory: (disk) => wrap(disk, (real) => ({
      add: (deviceId, token, platform) => {
        const previous = real.list().find((item) => item.deviceId === deviceId && item.token === token);
        const row = real.add(deviceId, token, platform);
        return previous ? withGeneration(disk, real, row, previous.generation) : row;
      },
    })),
  },
  {
    id: "M4 next generation derives from stored rows alone",
    invariant: /^P[34]:/,
    factory: (disk) => wrap(disk, (real) => ({
      add: (deviceId, token, platform) => {
        const stored = real.list();
        const row = real.add(deviceId, token, platform);
        return withGeneration(disk, real, row, Math.max(0, ...stored.map((item) => item.generation)) + 1);
      },
    })),
  },
  {
    id: "M5 targets returns expired rows",
    invariant: /^P5:/,
    factory: (disk) => wrap(disk, (real) => ({
      targets: () => real.list().map((item) => ({ deviceId: item.deviceId, token: item.token, generation: item.generation })),
    })),
  },
  {
    id: "M6 migrate sets expiresAt from addedAt",
    invariant: /^P8:/,
    factory: (disk) => wrap(disk, (real) => ({
      migrate: () => {
        const legacy = new Set(readRaw(disk).filter((row) => row.expiresAt === undefined).map((row) => `${row.deviceId}|${row.token}|${row.addedAt}`));
        const changed = real.migrate();
        rewrite(disk, readRaw(disk).map((row) => legacy.has(`${row.deviceId}|${row.token}|${row.addedAt}`)
          ? { ...row, expiresAt: new Date(Date.parse(String(row.addedAt)) + LIFETIME).toISOString() }
          : row));
        return changed;
      },
    })),
  },
  {
    id: "M7 removeForDevice ignores the device",
    invariant: /^P6:/,
    factory: (disk) => wrap(disk, (real) => ({
      removeForDevice: (_deviceId, token) => {
        const row = real.list().find((item) => item.token === token);
        return row ? real.removeForDevice(row.deviceId, token) : false;
      },
    })),
  },
  {
    id: "M8 migrate keeps the first row per device",
    invariant: /^P6:/,
    factory: (disk) => wrap(disk, (real) => ({
      migrate: () => {
        const seen = new Set<unknown>();
        rewrite(disk, readRaw(disk).filter((row) => (seen.has(row.deviceId) ? false : (seen.add(row.deviceId), true))));
        return real.migrate();
      },
    })),
  },
];

test("the push registration store keeps P1 to P8 under seeded sends, restarts and downgrades", { timeout: 300_000 }, (t) => {
  const started = performance.now();
  const counts = run(realStore, SEEDS);
  t.diagnostic(`push sim: ${SEEDS.length} seeds from ${SEEDS[0]}, ${STEPS} steps each, ${((performance.now() - started) / SEEDS.length).toFixed(0)} ms per seed, ${JSON.stringify(Object.fromEntries([...counts].sort()))}`);
  for (const op of ["add", "snapshot", "resolve", "unregister", "revoke", "advance", "restart", "downgradeWrite"]) assert.ok((counts.get(op) ?? 0) > 0, `the simulator ran ${op}`);
});

function staleReplay(factory: Factory, emptyFirst: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "inf-push-replay-"));
  try {
    const disk: Disk = { dir, key: createHash("sha256").update("push-replay").digest(), now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const store = factory(disk);
    store.add(DEVICES[0]!, TOKENS[0]!, "android");
    const [sent] = store.targets();
    if (emptyFirst) store.removeForDevice(DEVICES[0]!, TOKENS[0]!);
    const fresh = store.add(DEVICES[0]!, TOKENS[0]!, "android");
    store.removeIfExact(sent!);
    if (!store.targets().some((item) => tuple(item) === tuple(fresh))) {
      assert.fail(`P4: a DeviceNotRegistered ticket for ${tuple(sent!)} removed the later registration ${tuple(fresh)} (replay${emptyFirst ? " after the store emptied" : ""})`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the real store passes both stale ticket replays", () => {
  staleReplay(realStore, false);
  staleReplay(realStore, true);
});

for (const [id, emptyFirst] of [["M3", false], ["M4", true]] as const) {
  test(`the stale ticket replay catches ${id} through P4`, () => {
    const mutant = mutants.find((item) => item.id.startsWith(id))!;
    assert.throws(() => staleReplay(mutant.factory, emptyFirst), (error: unknown) => error instanceof Error && error.message.startsWith("P4:"));
  });
}

for (const mutant of mutants) {
  test(`the push simulator catches ${mutant.id}`, { timeout: 300_000 }, (t) => {
    let message = "";
    assert.throws(() => run(mutant.factory, SEEDS), (error: unknown) => {
      message = error instanceof Error ? error.message : String(error);
      return mutant.invariant.test(message);
    });
    t.diagnostic(message.split("\n")[0]!);
  });
}
