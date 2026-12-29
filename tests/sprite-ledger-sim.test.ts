import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { configurationModule } from "../packages/host/src/configuration-store.js";
import { ComparisonPass, reportFor } from "../packages/host/src/eval-comparison.js";
import { mergeRoots } from "../packages/host/src/eval-groups.js";
import { EvalHost } from "../packages/host/src/eval-host.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { outcomeModule } from "../packages/host/src/outcome-store.js";
import { HttpSpritesApi } from "../packages/host/src/sprites/api.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import type { SpriteRecord } from "../packages/host/src/sprites/types.js";
import type { Config } from "../packages/host/src/types.js";
import { SealedDirectorySyncError, unseal, writeSealed } from "../packages/host/src/vault.js";
import { groupId, NOW, PROJECT, seedJob, seedTasks, seedTrials } from "./fixtures/eval-comparison.js";

const KEY = Buffer.alloc(32, 17);
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
type LedgerFile = { version: 1; records: SpriteRecord[] };
type Mutation = "active-only" | "rotation" | "cold-reload" | "lookup" | "retention";

function directory(t: TestContext): string {
  const root = fs.mkdtempSync(join(tmpdir(), "sprite-history-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function read(file: string, scope: string): SpriteRecord[] {
  const value = unseal<LedgerFile>(KEY, scope, fs.readFileSync(file, "utf8"));
  assert.equal(value.version, 1);
  return value.records;
}

function legacyRecord(index: number, time: number): SpriteRecord {
  const at = iso(time);
  return {
    name: `sim-m-${index.toString(16).padStart(32, "0")}`,
    owner: { kind: "team-member", memberId: `member-${index}`, runId: "legacy" },
    createdAt: at, updatedAt: at, deletedAt: at, state: "deleted",
  };
}

function simulate(t: TestContext, seed: number, mutation?: Mutation) {
  t.diagnostic(`Sprite history seed ${seed}${mutation ? " " + mutation : ""}`);
  let state = seed;
  const pick = (bound: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * bound);
  };
  const root = directory(t);
  const file = join(root, "sprites.sealed");
  const history = join(root, "sprites-history");
  const files = () => fs.readdirSync(history).filter(path => path.endsWith(".sealed")).sort();
  const scope = (path: string) => "sprites-history:" + path.slice(0, -7);
  const segment = (path: string) => read(join(history, path), scope(path));
  let now = Date.parse(NOW);
  const open = () => new SpriteLedger(root, KEY, "sim-", () => now);
  const lookup = (name: string) => SpriteLedger.lookup(root, KEY, name);
  const initial = open();
  const golden = initial.begin({ kind: "golden", key: "kept" });
  initial.markLive(golden.name);
  const live: SpriteRecord = { ...golden, state: "live" };
  const cutoff = now - 40 * DAY;
  const old = Array.from({ length: 130 }, (_, i) => legacyRecord(i, cutoff + i * 1000));
  const expired = legacyRecord(131, cutoff - 1);
  writeSealed(file, KEY, "sprites", { version: 1, records: [live, expired, ...old] });
  const before = fs.readFileSync(file);
  assert.deepEqual(lookup(old[0].name), old[0]);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.existsSync(history), false);
  let ledger = open();
  const expected = new Map([live, ...old].map(record => [record.name, record]));
  const checkActive = (active: SpriteRecord[]) => {
    assert.deepEqual(read(file, "sprites"), active, "active-only");
    const snapshot = ledger.activeRecords();
    assert.deepEqual(snapshot, active, "active-only");
    if (snapshot[0]?.owner.kind === "golden") snapshot[0].owner.key = "changed";
    for (const record of active) assert.deepEqual(ledger.get(record.name), record, "active-only");
  };
  const reload = () => {
    ledger = open();
    const records = ledger.records();
    assert.equal(records.length, expected.size, "cold-reload");
    assert.deepEqual(new Map(records.map(row => [row.name, row])), expected, "cold-reload");
  };
  const verifySegments = () => {
    const names = files();
    const saved = new Map<string, SpriteRecord>();
    for (const path of names) {
      const records = segment(path);
      assert.ok(records.length > 0 && records.length <= 128, "rotation");
      assert.equal(fs.statSync(join(history, path)).mode & 0o777, 0o600);
      for (const record of records) {
        assert.equal(record.state, "deleted", "rotation");
        assert.ok(!saved.has(record.name), "rotation");
        saved.set(record.name, record);
      }
    }
    const deleted = [...expected.values()].filter(row => row.state === "deleted");
    assert.deepEqual(saved, new Map(deleted.map(row => [row.name, row])), "rotation");
  };

  if (mutation === "active-only") writeSealed(file, KEY, "sprites", { version: 1, records: [live, old[0]] });
  checkActive([live]);
  assert.equal(fs.statSync(history).mode & 0o777, 0o700);
  assert.equal(lookup(expired.name), undefined, "retention");
  const [first, second] = files();
  assert.ok(first && second, "rotation");
  if (mutation === "rotation") writeSealed(join(history, first), KEY, scope(first), { version: 1, records: old, order: old.map(row => row.name) });
  verifySegments();
  if (mutation === "cold-reload") fs.unlinkSync(join(history, second));
  reload();
  if (mutation === "lookup") fs.unlinkSync(join(history, first));
  assert.deepEqual(lookup(old[0].name), old[0], "lookup");
  assert.deepEqual(lookup(live.name), live, "lookup");
  const reads = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    assert.equal(lookup(expired.name), undefined, "lookup");
    assert.deepEqual(lookup(old[0].name), old[0], "lookup");
    const paths = reads.mock.calls.map(call => call.arguments[0]).filter(path => typeof path === "string" && path.startsWith(history));
    assert.ok(paths.length <= 1 && paths.every(path => path === join(history, first)), "lookup");
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  now++;
  ledger.markDeleted(old[0].name);
  expected.delete(old[0].name);
  if (mutation === "retention") {
    const records = old.slice(0, 128);
    writeSealed(join(history, first), KEY, scope(first), { version: 1, records, order: records.map(row => row.name) });
  }
  assert.equal(lookup(old[0].name), undefined, "retention");
  assert.equal(ledger.get(old[0].name), undefined, "retention");
  assert.deepEqual(ledger.get(old[1].name), old[1], "retention");
  reload();

  now += DAY;
  ledger.markDeleted("missing");
  assert.deepEqual(files(), [], "retention");
  for (const record of old) expected.delete(record.name);
  const names: string[] = [];
  const interrupt = 1 + pick(5119);
  let frozen: { path: string; sealed: Buffer } | undefined;
  for (let i = 0; i < 5120; i++) {
    now += pick(100) + 1;
    const owner = { kind: "team-member" as const, runId: "relay-" + "r".repeat(100), memberId: `worker-${i}-${"m".repeat(50)}` };
    const { name } = ledger.begin(owner);
    names.push(name);
    const creating: SpriteRecord = { name, owner, state: "creating", createdAt: iso(now), updatedAt: iso(now) };
    checkActive([live, creating]);
    now += pick(10);
    ledger.markLive(name);
    const running: SpriteRecord = { ...creating, state: "live", updatedAt: iso(now) };
    checkActive([live, running]);
    now += pick(10);
    const retireAfter = iso(now + pick(1000));
    ledger.retire(name, retireAfter);
    const retiring: SpriteRecord = { ...running, state: "retiring", retireAfter, updatedAt: iso(now) };
    checkActive([live, retiring]);
    now += pick(10);
    if (i === interrupt) {
      const failActive = pick(2) === 0;
      withFault(t, "renameSync", (_from, to) => (to === file) === failActive, () => {
        assert.throws(() => ledger.markDeleted(name), /injected storage fault/);
      });
      ledger = open();
      checkActive([live, retiring]);
      assert.deepEqual(lookup(name), retiring, "lookup");
    }
    ledger.markDeleted(name);
    const deleted: SpriteRecord = { ...retiring, state: "deleted", updatedAt: iso(now), deletedAt: iso(now) };
    expected.set(name, deleted);
    checkActive([live]);
    assert.deepEqual(ledger.get(name), deleted, "cold-reload");
    if (i < 2) assert.deepEqual(lookup(name), deleted, "lookup");
    if (i === 128) {
      const path = join(history, files()[0]);
      frozen = { path, sealed: fs.readFileSync(path) };
    }
    if (pick(512) === 0 || i === 256) {
      reload();
      const sample = names[pick(names.length)];
      assert.deepEqual(lookup(sample), expected.get(sample), "lookup");
    }
  }
  assert.ok(bytes({ version: 1, records: [...expected.values()] }) > 2 * 1024 * 1024);
  assert.ok(frozen);
  assert.deepEqual(fs.readFileSync(frozen.path), frozen.sealed, "rotation");
  verifySegments();
  reload();
  const last = names.at(-1)!;
  assert.deepEqual(lookup(last), expected.get(last), "lookup");
  now += 40 * DAY;
  ledger.markDeleted(last);
  assert.deepEqual(ledger.records().map(row => row.name), [live.name, last], "retention");
  assert.deepEqual(lookup(last), expected.get(last), "retention");
  now++;
  ledger = open();
  assert.deepEqual(ledger.records(), [live], "retention");
  assert.deepEqual(files(), [], "retention");
  assert.equal(lookup(last), undefined, "retention");
}

test("the Sprite ledger migrates v1 and rotates history across 5120 relay lifecycles", t => {
  const seed = Number(process.env.SPRITE_HISTORY_SIM_SEED ?? 573);
  assert.ok(Number.isSafeInteger(seed));
  simulate(t, seed);
});

test("the history simulator catches a persisted mutation of each invariant", t => {
  for (const invariant of ["active-only", "rotation", "cold-reload", "lookup", "retention"] as const) {
    assert.throws(() => simulate(t, 573, invariant), { name: "AssertionError", message: new RegExp(invariant) });
  }
});

function withFault(t: TestContext, method: "renameSync" | "fsyncSync", fail: (...args: unknown[]) => boolean, operation: () => void) {
  const original = fs[method];
  const patch = t.mock.method(fs, method, (...args: unknown[]) => {
    if (fail(...args)) throw new Error("injected storage fault");
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  try { operation(); } finally { patch.mock.restore(); syncBuiltinESMExports(); }
}

test("a failed active rename leaves the legacy ledger or reservation authoritative until retry", t => {
  const root = directory(t);
  const file = join(root, "sprites.sealed");
  const now = Date.parse(NOW);
  const open = () => new SpriteLedger(root, KEY, "sim-", () => now);
  const legacy = legacyRecord(1, now);
  writeSealed(file, KEY, "sprites", { version: 1, records: [legacy] });
  const failActive = (_from: unknown, to: unknown) => to === file;
  withFault(t, "renameSync", failActive, () => assert.throws(open, /injected storage fault/));
  assert.deepEqual(read(file, "sprites"), [legacy]);
  const ledger = open();
  const pending = ledger.begin({ kind: "check", checkId: "retry" });
  withFault(t, "renameSync", failActive, () => assert.throws(() => ledger.markDeleted(pending.name), /injected storage fault/));
  assert.deepEqual(ledger.get(pending.name), pending);
  assert.deepEqual(SpriteLedger.lookup(root, KEY, pending.name), pending);
  const recovered = open();
  assert.deepEqual(recovered.records(), [legacy, pending]);
  recovered.retire(pending.name, NOW);
  const dir = fs.statSync(root);
  withFault(t, "fsyncSync", fd => typeof fd === "number" && fs.fstatSync(fd).ino === dir.ino, () => {
    assert.throws(() => recovered.markDeleted(pending.name), SealedDirectorySyncError);
    assert.equal(recovered.get(pending.name)?.state, "deleted");
    assert.throws(() => recovered.markDeleted(pending.name), SealedDirectorySyncError);
  });
  recovered.markDeleted(pending.name);
  const records = open().records();
  assert.equal(records.length, 2);
  assert.deepEqual(records.find(row => row.name === legacy.name), legacy);
  assert.equal(records.find(row => row.name === pending.name)?.retireAfter, NOW);
  assert.deepEqual(read(file, "sprites"), []);
});

test("migration retries a failed history directory sync before it removes the legacy rows", t => {
  const root = directory(t);
  const file = join(root, "sprites.sealed");
  const history = join(root, "sprites-history");
  const now = Date.parse(NOW);
  const open = () => new SpriteLedger(root, KEY, "sim-", () => now);
  const legacy = legacyRecord(1, now);
  writeSealed(file, KEY, "sprites", { version: 1, records: [legacy] });
  fs.mkdirSync(history, { mode: 0o700 });
  const dir = fs.statSync(history);
  withFault(t, "fsyncSync", fd => typeof fd === "number" && fs.fstatSync(fd).ino === dir.ino, () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(open, SealedDirectorySyncError);
      assert.deepEqual(read(file, "sprites"), [legacy]);
    }
  });
  assert.deepEqual(open().records(), [legacy]);
  assert.deepEqual(read(file, "sprites"), []);
});

test("reservation order survives timestamp ties and expirations after a clock rollback", t => {
  const root = directory(t);
  let now = Date.parse(NOW);
  const open = () => new SpriteLedger(root, KEY, "sim-", () => now);
  const ledger = open();
  const image = ledger.begin({ kind: "golden", key: "image" });
  ledger.markLive(image.name);
  const check = (checkId: string) => ledger.begin({ kind: "check", checkId }).name;
  const first = check("first");
  const second = check("second");
  ledger.markDeleted(second);
  const third = check("third");
  now -= 60_000;
  ledger.markDeleted(first);
  for (const current of [ledger, open()]) {
    assert.deepEqual(current.records().map(row => row.name), [image.name, first, second, third]);
  }
  now += 40 * DAY + 30_000;
  ledger.markDeleted("missing");
  for (const current of [ledger, open()]) {
    assert.deepEqual(current.records().map(row => row.name), [image.name, second, third]);
  }
});

test("the active cap and private authenticated history fail closed", t => {
  const root = directory(t);
  const open = () => new SpriteLedger(root, KEY, "sim-", () => Date.parse(NOW));
  const ledger = open();
  const active = join(root, "sprites.sealed");
  const { name } = ledger.begin({ kind: "check", checkId: "small" });
  const before = fs.readFileSync(active);
  assert.throws(() => ledger.begin({ kind: "check", checkId: "x".repeat(2 * 1024 * 1024) }), /size limit/);
  assert.deepEqual(fs.readFileSync(active), before);
  fs.chmodSync(active, 0o640);
  assert.throws(open, /Sprite ledger is unreadable/);
  fs.chmodSync(active, 0o600);
  ledger.markDeleted(name);
  const history = join(root, "sprites-history");
  const file = join(history, fs.readdirSync(history)[0]);
  const sealed = fs.readFileSync(file);
  assert.equal(SpriteLedger.lookup(root, KEY, "missing"), undefined);
  for (const [path, mode] of [[history, 0o700], [file, 0o600]] as const) {
    fs.chmodSync(path, mode | 0o040);
    assert.throws(open, /Sprite ledger is unreadable/);
    assert.throws(() => SpriteLedger.lookup(root, KEY, "missing"), /Sprite ledger is unreadable/);
    assert.throws(() => SpriteLedger.lookup(root, KEY, name), /Sprite ledger is unreadable/);
    fs.chmodSync(path, mode);
  }
  fs.renameSync(file, join(history, "000000000099.sealed"));
  assert.throws(open, /Sprite ledger is unreadable/);
  assert.deepEqual(fs.readFileSync(join(history, "000000000099.sealed")), sealed);
});

test("a sweep runs eight deletes concurrently and retries only the failure", async t => {
  const root = directory(t);
  const config = spritesConfigSchema.parse({
    tokenPath: join(root, "token"), namePrefix: "sim-",
    pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
  });
  const now = () => Date.parse(NOW);
  const open = () => new SpriteLedger(root, KEY, config.namePrefix, now);
  const ledger = open();
  const names = Array.from({ length: 21 }, (_, index) => {
    const { name } = ledger.begin({ kind: "check", checkId: `check-${index}` });
    ledger.retire(name, NOW);
    return name;
  });
  const failed = names[2];
  const calls: string[] = [];
  const api = new HttpSpritesApi(config, () => assert.fail("Unexpected network access"));
  const remote = new Map(names.map(name => [name, { name, labels: ["owner"], status: "running", createdAt: NOW }]));
  api.listSprites = async () => [...remote.values()];
  api.getSprite = async name => remote.get(name);
  let active = 0, peak = 0;
  api.deleteSprite = async name => {
    calls.push(name);
    peak = Math.max(peak, ++active);
    await nextTurn();
    active--;
    if (name === failed && calls.length <= names.length) throw new Error("transient failure");
    remote.delete(name);
  };
  const sweep = new SpriteSweep(config, ledger, api, "owner", now);
  await sweep.sweep();
  assert.equal(peak, 8);
  assert.deepEqual([...calls].sort(), [...names].sort());
  const saved = open();
  for (const name of names) assert.equal(saved.get(name)?.state, name === failed ? "retiring" : "deleted");
  await sweep.sweep();
  assert.deepEqual(calls.slice(names.length), [failed]);
  assert.equal(open().get(failed)?.state, "deleted");
  sweep.close();
});

function comparison(t: TestContext, kind: "compare" | "confirm" = "compare") {
  const root = fs.mkdtempSync(join(tmpdir(), "eval-stats-"));
  const config: Config = {
    stateDir: join(root, "state"), runDir: join(root, "run"), keyFile: join(root, "key"),
    projects: [{ id: PROJECT, name: PROJECT, path: root }], agents: {}, tokens: [],
    environment: "cloud", enableDemo: false, maxSessions: 1, port: 0, origin: "https://example.invalid",
  };
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: KEY });
  const now = () => NOW;
  store.register(outcomeModule({ now }));
  store.register(configurationModule());
  const host = new EvalHost({
    config, store, now, runs: () => [], hostLoad: { held: () => undefined },
    source: { mirrorPath: () => root, status: () => ({ mode: "laptop" }) },
    halt: () => ({ check: () => ({ state: "clear" }) }),
  });
  t.after(() => {
    host.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const jobId = "job-bootstrap";
  const tasks = seedTasks({ store }, 48, kind === "confirm");
  seedJob({ store }, { jobId, kind, tasks });
  seedTrials({ store }, jobId, tasks, [tasks.map((_, i) => i % 4), tasks.map((_, i) => (i * 3 + 1) % 4)]);
  const pass = new ComparisonPass({ store, config, now });
  const saved = () => store.read(db => ({
    report: reportFor(db, jobId),
    priors: db.all("SELECT * FROM eval_priors ORDER BY prior_id"),
    stamp: db.get<{ reported_at: string | null }>("SELECT reported_at FROM eval_jobs WHERE job_id = ?", jobId)?.reported_at,
  }));
  return { pass, host, saved, store };
}

function workerResults(t: TestContext) {
  const messages: unknown[] = [];
  const exits: Promise<void>[] = [];
  const listen = (worker: Worker) => {
    exits.push(new Promise(resolve => worker.once("exit", () => resolve())));
    worker.once("message", (result: unknown) => {
      if (result && typeof result === "object" && "pairs" in result) messages.push(result);
    });
  };
  process.on("worker", listen);
  t.after(() => { process.off("worker", listen); });
  return { messages, exits };
}

test("the comparison worker yields to the host and writes byte-identical report data and priors", async t => {
  const sync = comparison(t);
  const background = comparison(t);
  assert.equal(sync.pass.step(), "reported");
  const expected = sync.saved();
  assert.ok("pairs" in expected.report && expected.report.pairs[0]?.interval);
  assert.equal(expected.priors.length, 2);
  const { messages } = workerResults(t);
  const pending = background.pass.stepAsync();
  await nextTurn();
  assert.equal(background.saved().stamp, null);
  assert.equal(await pending, "reported");
  assert.equal(messages.length, 1);
  assert.equal(JSON.stringify(background.saved()), JSON.stringify(expected));
  assert.equal(await background.pass.stepAsync(), "idle");
});

test("a concurrent reporter wins the atomic job claim while the worker runs", async t => {
  const { pass, saved } = comparison(t);
  const pending = pass.stepAsync();
  assert.equal(pass.step(), "reported");
  const winner = saved();
  assert.equal(await pending, "idle");
  assert.deepEqual(saved(), winner);
});

test("a confirm retries when a task leaves holdout during the bootstrap", async t => {
  const { pass, saved, store } = comparison(t, "confirm");
  const pending = pass.stepAsync();
  store.write(tx => mergeRoots(tx, [groupId(0)], true));
  assert.equal(await pending, "waiting");
  assert.equal(saved().stamp, null);
  assert.deepEqual(saved().priors, []);
  assert.equal(await pass.stepAsync(), "reported");
  const { report, priors } = saved();
  assert.ok("tasks" in report);
  assert.deepEqual(report.tasks, { planned: 48, analysed: 47, leftHoldout: 1 });
  assert.deepEqual(priors.map(row => [row.set_kind, row.tasks]), [["holdout", 47], ["holdout", 47]]);
});

test("two worker timeouts record an unreadable report without blocking the host thread", async t => {
  const { pass, saved } = comparison(t);
  const { messages, exits } = workerResults(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = pass.stepAsync();
  t.mock.timers.tick(60_000);
  assert.equal(await first, "waiting");
  assert.equal(saved().stamp, null);
  const retry = pass.stepAsync();
  t.mock.timers.tick(60_000);
  assert.equal(await retry, "unreadable");
  await Promise.all(exits);
  assert.equal(exits.length, 2);
  assert.equal(messages.length, 0);
  const { report, stamp, priors } = saved();
  assert.equal(stamp, NOW);
  assert.deepEqual(report, { unreadable: true });
  assert.equal(priors.length, 0);
});

test("host ticks share one comparison, idle drains it and close terminates the next worker", async t => {
  const { messages, exits } = workerResults(t);
  const first = comparison(t);
  first.host.tick();
  first.host.tick();
  await first.host.idle();
  assert.equal(first.saved().stamp, NOW);
  assert.equal(messages.length, 1);
  const stopped = comparison(t);
  stopped.host.tick();
  stopped.host.close();
  await stopped.host.idle();
  await Promise.all(exits);
  assert.equal(exits.length, 2);
  assert.equal(messages.length, 1);
  assert.equal(stopped.saved().stamp, null);
  assert.deepEqual(stopped.saved().priors, []);
  assert.deepEqual(stopped.saved().report, { status: 409, code: "report-not-ready" });
});
