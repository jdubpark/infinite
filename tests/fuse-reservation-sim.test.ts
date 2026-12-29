import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { BASELINE_FILE, readBaseline } from "../packages/host/src/fuse/baseline.js";
import { FuseService } from "../packages/host/src/fuse/service.js";
import type { FuseLaunch, FusePeriodCeilings, FuseSpendReader } from "../packages/host/src/fuse/types.js";
import { createFuseSpendReader } from "../packages/host/src/fuse/usage-reader.js";
import { Manager } from "../packages/host/src/manager.js";
import type { Config } from "../packages/host/src/types.js";
import { UsageService, type UsageSessionRow } from "../packages/host/src/usage-service.js";
import { rand } from "./outcome-sim-script.js";

const DAY = 86_400_000;
const START = Date.parse("2026-11-13T10:00:00.000Z");
const STALE_MS = 1000;
const CAUSE = { tokens: "tokens", listUsd: "list-usd", spentUsd: "spent-usd" } as const;
const mutations = {
  "never-reconciled": "the reader reports available before the first successful tick",
  "failed-start": "a failed worker start consumes a reservation",
  "empty-exit": "the ledger misses a fully covered exit with no usage records",
  burst: "an ordinary launch bypasses a full scope",
  retry: "a duplicate request uses a new launch ID",
  ledger: "a usage reader drops the IDs of recorded sessions",
  release: "the caller loses a release",
  refund: "the caller loses a refund",
  restart: "recovery misses the session created just before a crash",
  stale: "a successful reconciliation never expires",
  failure: "an explicit reconciliation failure goes unreported",
} as const;
type Invariant = keyof typeof mutations;
type Project = "p" | "q";
type Window = "day" | "week";
type Charge = {
  project: Project;
  at: number;
  phase: "admitted" | "started" | "unmeasured" | "measured";
  tokens?: number;
};

async function simulate(seed: number, mutation?: Invariant) {
  const r = rand(seed);
  const target = seed & 1 ? "p" : "host";
  const window: Window = seed & 2 ? "week" : "day";
  const metric = (["tokens", "listUsd", "spentUsd"] as const)[Math.floor((seed >>> 0) / 4) % 3]!;
  const unit = (scope: Project | "host") => scope === "host" ? 16 : 8;
  const capacity = r.int(3, 5);
  const limit = 4 + capacity * unit(target);
  const ceiling = (scope: Project | "host", period: Window): FusePeriodCeilings =>
    scope === target && period === window ? { [metric]: metric === "tokens" ? limit : limit / 32 } : { tokens: 100_000 };
  const limits = (scope: Project | "host") => ({
    launchesPerHour: 1000, day: ceiling(scope, "day"), week: ceiling(scope, "week"),
    unmeasuredTokenEstimate: unit(scope), unmeasuredUsdEstimate: unit(scope) / 32,
  });
  const stateDir = mkdtempSync(join(tmpdir(), "fuse-reservations-"));
  const config: Config = {
    stateDir, runDir: stateDir, keyFile: join(stateDir, "key"), environment: "local",
    port: 4780, origin: "http://127.0.0.1:4780", tokens: [], agents: {}, enableDemo: false, maxSessions: 1000,
    projects: ["p", "q"].map(id => ({ id, name: id, path: join(stateDir, id) })),
    autonomy: { fuse: { host: limits("host"), projects: { p: limits("p"), q: limits("q") } } },
    usage: { prices: { "test/model": { input: 31_250, output: 0 } }, accounts: {}, budgets: {} },
  };
  const key = randomBytes(32);
  const charges = new Map<string, Charge>();
  const sessions = new Set<string>();
  const journal = new Map<string, { tokens: number; at: number }>();
  const emptyExits = new Set<string>();
  let now = START, step = 0, serial = 0;
  let available = false;
  const clock = () => now;
  const where = (name: Invariant) => `${name}: FUSE_SIM_SEED=${seed} step ${step} ${target} ${window} ${metric}`;
  const manager = {
    events(id: string, after: number) {
      if (after === 0 && emptyExits.has(id)) {
        const data = { coverage: "complete", finalDrain: "complete" };
        return { events: [{ seq: 1, type: "usage-coverage", at: new Date(now).toISOString(), data }], cursor: 1, more: false };
      }
      const record = journal.get(id);
      if (!record || after > 0) return { events: [], cursor: after, more: false };
      const at = new Date(record.at).toISOString();
      const data = {
        provider: "opencode", providerId: "test", modelId: "model", modelSource: "reported",
        completedAt: at, reportedCost: 0, messageId: id, partId: "part",
        tokens: { input: record.tokens, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      };
      return { events: [{ seq: 1, type: "usage", at, data }], cursor: 1, more: false };
    },
  } as unknown as Manager;

  function boot() {
    const store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key });
    const usage = new UsageService(config, key, manager, store, {
      now: clock, reconcileStaleMs: mutation === "stale" ? Infinity : STALE_MS,
    });
    const read = createFuseSpendReader(usage);
    const spend: FuseSpendReader = input => {
      const sample = read(input);
      if (mutation === "never-reconciled") return { ...sample, available: true };
      if (mutation === "ledger") return { ...sample, recordedSessionIds: undefined };
      return sample;
    };
    const fuse = new FuseService({
      config, key, store, spend, now: clock,
      sessionExists: id => mutation !== "restart" && sessions.has(id),
    });
    return { store, usage, fuse };
  }
  let live = boot();

  function expected(scope: Project | "host", period: Window) {
    const since = period === "day" ? now - now % DAY : now - 7 * DAY;
    let tokens = 0, count = 0;
    for (const charge of charges.values()) {
      if (scope !== "host" && charge.project !== scope) continue;
      if (charge.at < since || charge.at > now) continue;
      if (charge.phase === "measured") tokens += charge.tokens!;
      else count++;
    }
    tokens += count * unit(scope);
    return { tokens, listUsd: tokens / 32, spentUsd: tokens / 32, unmeasuredSessions: count };
  }
  function reason(scope: Project | "host") {
    if (!available) return "unmeasurable";
    if (scope === target && expected(scope, window).tokens >= limit) return CAUSE[metric];
    return undefined;
  }
  function check(name: Invariant) {
    const context = where(name);
    const view = live.fuse.view();
    assert.equal(view.authoritative, true, context);
    assert.equal(view.writeFailedAt, undefined, context);
    for (const scope of ["host", "p", "q"] as const) {
      const status = scope === "host" ? view.host : view.projects.find(p => p.projectId === scope)!;
      const cause = reason(scope);
      assert.equal(status.state, cause ? "open" : "closed", context);
      assert.equal(status.trip?.cause, cause, context);
      if (cause) assert.equal(status.trip?.window, available ? window : "day", context);
      for (const period of ["day", "week"] as const) {
        const reading = status[period]!;
        const { tokens, listUsd, spentUsd, unmeasuredSessions } = reading;
        assert.equal(reading.available, available, context);
        assert.deepEqual({ tokens, listUsd, spentUsd, unmeasuredSessions }, available ? expected(scope, period)
          : { tokens: 0, listUsd: 0, spentUsd: 0, unmeasuredSessions: 0 }, `${context} ${scope} ${period}`);
      }
      const gate = live.fuse.check(scope === "host" ? {} : { projectId: scope });
      const refusal = reason("host") ?? cause;
      assert.equal(gate.state, refusal ? "open" : "closed", context);
      if (gate.state === "open") assert.equal(gate.cause, refusal, context);
    }
    if (!available) {
      assert.deepEqual(live.usage.spendWindow({ scope: "host", sinceMs: START, now }),
        { tokens: 0, listUsd: 0, spentUsd: 0, unmeasuredSessions: 0, available: false }, context);
    }
    step++;
  }

  function admit(project: Project, id = `launch-${++serial}`, name: Invariant = "burst") {
    const duplicate = charges.has(id);
    const cause = reason("host") ?? reason(project);
    const launch: FuseLaunch = {
      launchId: mutation === "retry" && duplicate ? `${id}-again` : id,
      projectId: project, purpose: "work", profileId: "test",
      role: mutation === "burst" && cause === CAUSE[metric] ? "permission-coordinator" : "implementer",
    };
    const result = live.fuse.admit(launch);
    if (duplicate) {
      assert.deepEqual(result, { ok: true, repeat: true, launchId: id }, where("retry"));
    } else if (cause) {
      assert.ok(!result.ok && "open" in result, where(name));
      assert.equal(result.open.cause, cause, where(name));
      assert.equal(result.open.scope, reason("host") ? "host" : "project", where(name));
    } else {
      assert.deepEqual(result, { ok: true, launchId: id }, where(name));
      charges.set(id, { project, at: now, phase: "admitted" });
      assert.ok(expected(target, window).tokens <= limit, where("burst"));
    }
    check(duplicate ? "retry" : name);
    return id;
  }
  function start(id: string) {
    sessions.add(id);
    live.fuse.started(id);
    const charge = charges.get(id)!;
    if (charge.phase === "admitted") charge.phase = "started";
    check("burst");
  }
  function cancel(id: string, action: "refund" | "release") {
    if (mutation !== action) live.fuse[action](id);
    charges.delete(id);
    check(action);
  }
  async function ingest(id: string, tokens?: number) {
    const charge = charges.get(id)!;
    if (tokens !== undefined) journal.set(id, { tokens, at: now });
    const row = {
      id, projectId: charge.project, createdAt: new Date(charge.at).toISOString(), status: "running",
      ...(tokens === undefined ? { provider: "claude" } : { provider: "opencode", runtime: { nativeUi: "opencode" } }),
    } as unknown as UsageSessionRow;
    await live.usage.tick([row]);
    charge.phase = tokens === undefined ? "unmeasured" : "measured";
    charge.tokens = tokens;
    charge.at = now;
    available = true;
    check("ledger");
  }
  async function restart(source: "both" | "file" | "store" = "both") {
    live.usage.close();
    if (source === "file") live.store.write(tx => { tx.run("DELETE FROM fuse_launches"); });
    live.store.close();
    if (source === "store") unlinkSync(join(stateDir, BASELINE_FILE));
    live = boot();
    for (const [id, charge] of charges) {
      if (charge.phase !== "admitted") continue;
      if (sessions.has(id)) charge.phase = "started";
      else charges.delete(id);
    }
    available = false;
    check("never-reconciled");
    await reconcile("restart");
  }
  async function reconcile(name: Invariant = "ledger") {
    await live.usage.tick([]);
    available = true;
    check(name);
  }
  async function fail(name: "failure" | "stale") {
    if (name === "stale") {
      await reconcile();
      now += STALE_MS;
      check(name);
      now++;
    } else if (mutation !== "failure") live.usage.markReconciliationFailed();
    available = false;
    check(name);
    admit("p", undefined, name);
    await reconcile();
  }
  const pickProject = (): Project => target === "host" ? r.pick(["p", "q"] as const) : "p";
  const ids = (phase: Charge["phase"]) => [...charges].filter(([, charge]) => charge.phase === phase).map(([id]) => id);

  async function failedStart() {
    const id = admit("p", randomUUID());
    const cwd = join(stateDir, "p");
    mkdirSync(cwd, { recursive: true });
    const launcher = new Manager({
      ...config, enableDemo: true, agents: { demo: { command: process.execPath, args: [] } }, teams: { workspaceDir: stateDir },
    }, key);
    launcher.useFuse(live.fuse);
    launcher["startWorker"] = async () => {
      if (mutation === "failed-start") live.fuse.started(id);
      throw new Error("worker spawn failed");
    };
    await assert.rejects(launcher.createTeamSession(
      { requestId: id, projectId: "p", provider: "demo", title: "Test", prompt: "Test" },
      { runId: randomUUID(), memberId: randomUUID(), role: "implementer", revision: 1 }, cwd,
    ), /worker spawn failed/);
    assert.equal(existsSync(join(stateDir, "sessions", id)), false, where("failed-start"));
    const listed = await launcher.list();
    assert.ok(!listed.some(row => row.id === id), where("failed-start"));
    await live.usage.tick(listed);
    charges.delete(id);
    check("failed-start");
    return id;
  }

  async function emptyExit() {
    const id = admit("p");
    start(id);
    const row = {
      id, projectId: "p", provider: "opencode", runtime: { nativeUi: "opencode" }, createdAt: new Date(now).toISOString(), status: "running",
    } as unknown as UsageSessionRow;
    await live.usage.tick([row]);
    check("empty-exit");
    emptyExits.add(id);
    await live.usage.tick([{ ...row, status: mutation === "empty-exit" ? "running" : "exited" }]);
    charges.delete(id);
    check("empty-exit");
    return id;
  }

  try {
    check("never-reconciled");
    admit("p", undefined, "never-reconciled");
    await reconcile();
    await fail("failure");
    charges.set("prior", { project: "p", at: now, phase: "started" });
    await ingest("prior", 4);
    const burst = Array.from({ length: capacity }, () => admit(pickProject()));
    const first = burst[0]!, second = burst[1]!, third = burst[2]!;
    admit(pickProject());
    admit(charges.get(first)!.project, first);
    start(first);
    start(first);
    admit(charges.get(first)!.project, first);
    assert.ok(live.fuse.tick(), where("burst"));
    check("burst");
    assert.equal(live.fuse.interrupts()[0]?.cause, CAUSE[metric], where("burst"));
    const project = charges.get(second)!.project;
    cancel(second, "release");
    assert.equal(live.fuse.interrupts().length, 0, where("release"));
    admit(project, second);
    admit(pickProject());
    cancel(second, "refund");
    await ingest(first, unit(target));
    sessions.add(third);
    await restart();
    await fail("stale");
    await fail("failure");
    const other = admit("q");
    start(other);
    await ingest(other);
    if (target === "host") admit("p");
    else admit("q");
    for (let i = 0; i < 24; i++) {
      const waiting = ids("admitted"), started = ids("started").filter(id => id !== third);
      const action = r.int(0, 9);
      if (action <= 2) admit(r.pick(["p", "q"] as const));
      else if (action === 3 && waiting.length) start(r.pick(waiting));
      else if (action === 4 && waiting.length) cancel(r.pick(waiting), r.pick(["release", "refund"] as const));
      else if (action === 5 && started.length) await ingest(r.pick(started), unit(target));
      else if (action === 6) await restart();
      else if (action === 7) await fail(r.pick(["failure", "stale"] as const));
      else if (action === 8 && waiting.length) {
        const id = r.pick(waiting);
        admit(charges.get(id)!.project, id);
      } else check("burst");
    }
    await restart();
    now = START + 2 * 3_600_000;
    await reconcile();
    await restart();
    now = START + 49 * 3_600_000;
    await reconcile();
    assert.ok(live.fuse.tick(), where("restart"));
    check("restart");
    await restart(seed & 4 ? "file" : "store");
    now = START + 7 * DAY;
    await reconcile();
    await restart();
    now++;
    await reconcile();
    const retry = admit("p");
    cancel(retry, "release");
    now += 30 * 60_000;
    await reconcile();
    admit("p", retry);
    now += 30 * 60_000;
    await reconcile();
    assert.equal(live.fuse.view().host.hour.launches, 0, where("retry"));
    start(retry);
    await ingest(retry, 1);
    const failed = await failedStart();
    const exited = await emptyExit();
    await restart();
    now += 3_600_001;
    await reconcile();
    admit("p");
    const baseline = readBaseline(join(stateDir, BASELINE_FILE), key);
    assert.ok(baseline, where("restart"));
    assert.ok(!baseline.launches.some(row => row.launchId === failed), where("failed-start"));
    assert.ok(!baseline.launches.some(row => row.launchId === exited), where("empty-exit"));
  } finally {
    live.usage.close();
    live.store.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

const seeds = process.env.FUSE_SIM_SEED === undefined
  ? Array.from({ length: 12 }, (_, index) => index)
  : [Number(process.env.FUSE_SIM_SEED)];
assert.ok(seeds.every(Number.isSafeInteger), "FUSE_SIM_SEED must be an integer");

test("the spend fuse keeps reservations across bursts, reconciliation and restart", async t => {
  for (const seed of seeds) {
    t.diagnostic(`FUSE_SIM_SEED=${seed}`);
    await simulate(seed);
  }
});

for (const name of Object.keys(mutations) as Invariant[]) {
  test(`the reservation simulator catches when ${mutations[name]}`, async t => {
    const seed = seeds[0]!;
    t.diagnostic(`FUSE_SIM_SEED=${seed}`);
    await assert.rejects(simulate(seed, name), (error: unknown) =>
      error instanceof assert.AssertionError && error.message.startsWith(`${name}:`));
  });
}
