import test from "node:test";
import assert from "node:assert/strict";
import { SignalService } from "../packages/host/src/signals/service.js";
import type { MainCheckNotice, MainCheckService } from "../packages/host/src/main-check.js";
import { anchorOf } from "../packages/host/src/main-check-anchors.js";
import type { MainCheckPorts } from "../packages/host/src/main-check-ports.js";
import { checksDigest, outcomeOf, type CheckSummary, type MainCheckRecord, type Retiring } from "../packages/host/src/main-check-state.js";
import type { CensusResult, EarlierProcesses } from "../packages/host/src/process-census.js";
import type { Config } from "../packages/host/src/types.js";
import type { Counts } from "./outcome-sim-script.js";
import { simulate, type Variant, Violation } from "./fixtures/main-check-sim.js";

const DEFAULT_SEEDS = 200;
const ONLY = process.env.MAIN_CHECK_SIM_SEED;
const COUNT = Number(process.env.MAIN_CHECK_SIM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.MAIN_CHECK_SIM_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "MAIN_CHECK_SIM_SEED, MAIN_CHECK_SIM_SEEDS and MAIN_CHECK_SIM_BASE take integers");
const DEFAULT_CORPUS = ONLY === undefined && COUNT === DEFAULT_SEEDS && BASE_SEED === 1;

const sortedCounts = (counts: Counts) => Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1));

async function sweep(seeds: readonly number[], counts: Counts, variant: Variant = {}): Promise<Violation | undefined> {
  for (const seed of seeds) {
    try { await simulate(seed, counts, variant); }
    catch (error) {
      if (error instanceof Violation) return error;
      throw error;
    }
  }
  return undefined;
}

const FLOORS: Readonly<Record<string, number>> = {
  "stop:after-create": 8, "stop:after-admission": 18, "stop:after-witness": 50, "stop:after-finish": 22, "stop:after-retire": 20,
  "stop:after-observe": 70, "stop:after-told": 2, "stop:after-waiting": 37, "stop:after-settle": 3,
  "restart:clean": 140, "restart:stopped-in-close": 4, "reboot": 120, "drain:reboot": 28, "record:unreadable": 41, "restore:some": 40,
  "r8:start:recording": 59, "r8:start:recorded": 58, "r8:reread:recording": 2, "r8:reread:recorded": 1,
  "admission:alpha": 415, "admission:beta": 309, "start:sudo": 32, "setting:off": 69,
  "fetch:next:observed": 730, "fetch:revert:observed": 319, "fetch:repeat:observed": 265, "fetch:duplicate:observed": 186,
  "fetch:late:observed": 24, "fetch:late:ignored": 178, "fetch:foreign:ignored": 70,
  "halt:during-check": 44, "halt:check-interrupted": 19, "halt:first": 21, "waiting:halt": 132,
  "checks:changed-at-measured-head": 28, "command:from-earlier-checks": 3, "command:drained": 277,
  "census:run:clean": 1097, "census:run:finds": 700, "census:run:fail": 45, "census:root:fail": 121,
  "removal:fail": 17, "waiting:cleanup": 5, "waiting:processes": 296, "retire:removed:earlier": 219,
  "ambient:started": 851, "escaper:new-pid": 64, "escaper:reused-pid": 77, "census:run:excused": 899, "census:run:excused:after-boot": 56,
  "waiting:another-check": 248, "waiting:attempts": 99, "waiting:execution-identity": 13, "waiting:census-unavailable": 29,
  "waiting:host-load": 22, "waiting:storage": 17,
  "outcome:passed": 174, "outcome:failed": 88, "outcome:error:copy-changed": 77, "outcome:error:workspace": 90,
  "outcome:error:command-unavailable": 32, "outcome:error:stop-unconfirmed": 41, "outcome:interrupted:time-limit": 39,
  "outcome:interrupted:host-stop": 40, "outcome:interrupted:halt": 19,
  "health:failed": 86, "health:passed": 42, "health:fixed-before-told": 7, "told:changed": 86,
  "notice:offered:failed": 88, "notice:offered:passed": 21, "notice:withheld:told-failed-health-absent": 64,
  "notice:accepted:at-once": 76, "notice:accepted:late": 17, "notice:accepted:out-of-order": 2, "notice:accepted:stale": 6,
  "notice:never": 17, "notice:offered-again-after-flight": 5,
};

test("the main check keeps its invariants across host stops, halts, faults and late acceptances", async t => {
  const counts: Counts = {};
  const started = performance.now();
  const violation = await sweep(SEEDS, counts);
  if (violation) throw violation;
  t.diagnostic(`main-check sim: ${SEEDS.length} seeds from ${SEEDS[0]} in ${((performance.now() - started) / 1000).toFixed(1)} s, ${JSON.stringify(Object.fromEntries(sortedCounts(counts)))}`);
  if (!DEFAULT_CORPUS) return t.diagnostic("coverage floors are off: they describe the default corpus, and a MAIN_CHECK_SIM_* setting changed it");
  for (const [name, floor] of Object.entries(FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
  }
});

type Slot = { record?: MainCheckRecord; unreadable?: true };
type Private = {
  config: Config;
  ports: MainCheckPorts;
  slots: Map<string, Slot>;
  retirement: Map<string, string>;
  listed: boolean;
  load(projectId: string): void;
  phase: { kind: string; active?: unknown };
  unwritten: Set<unknown>;
  hostBusy(projectId: string): string | undefined;
  pollHalt(active: unknown): void;
  pick(record: MainCheckRecord, digest: string): { head: string } | { waiting: "attempts" } | undefined;
  commit(projectId: string, next: MainCheckRecord): boolean;
  settled(projectId: string, record: MainCheckRecord): MainCheckRecord;
  removable(projectId: string, entry: Retiring, result: CensusResult): boolean;
  halted(projectId: string): boolean;
  stop(active: unknown, reason: "halt" | "host-stop" | "time-limit"): void;
  offer(projectId: string, slot: Slot, now: number): MainCheckNotice | undefined;
  notices(): MainCheckNotice[];
};
const internals = (service: MainCheckService) => service as unknown as Private;

test("failing and passing main checks never write a project signal", async t => {
  const counts: Counts = {};
  const signals = {
    record: t.mock.method(SignalService.prototype, "record"),
    recordAll: t.mock.method(SignalService.prototype, "recordAll"),
    recordScan: t.mock.method(SignalService.prototype, "recordScan"),
  };
  for (let seed = 1; seed <= 200 && !(counts["outcome:failed"] && counts["outcome:passed"]); seed++) {
    await simulate(seed, counts, { patch(service) {
      Object.assign(internals(service).ports, { signals });
    } });
  }
  assert.ok(counts["outcome:failed"] > 0);
  assert.ok(counts["outcome:passed"] > 0);
  for (const spy of Object.values(signals)) assert.equal(spy.mock.callCount(), 0);
});
const patch = (change: (host: Private) => void): Variant => ({ patch: service => change(internals(service)) });

async function anchorNow(host: Private, projectId: string, entry: Retiring) {
  const boot = host.ports.bootId();
  const census = await host.ports.processes.census({ boot, processes: [], sessions: [], groups: [] }, entry.root, host.config.teams?.commandPrefix);
  const anchor = await anchorOf(boot, census, pid => host.ports.processes.start(pid));
  if (anchor) host.ports.anchors.write(projectId, entry.directory, anchor);
}

type Mutation = { name: string; invariant: string; variant: Variant };

const MUTATIONS: readonly Mutation[] = [
  { name: "the host-wide gate looks only at the project's own run directories", invariant: "I1",
    variant: patch(host => {
      host.hostBusy = projectId => host.slots.get(projectId)?.record?.retiring?.length ? host.retirement.get(projectId) ?? "processes" : undefined;
    }) },
  { name: "the host-wide gate skips an unreadable record", invariant: "I1",
    variant: patch(host => {
      host.hostBusy = projectId => {
        if (host.slots.get(projectId)?.record?.retiring?.length) return host.retirement.get(projectId) ?? "processes";
        if (!host.listed || (host.phase.kind === "running" && host.phase.active) || host.unwritten.size > 0) return "another-check";
        for (const slot of host.slots.values()) if (slot.record?.running || slot.record?.retiring?.length) return "another-check";
        return undefined;
      };
    }) },
  { name: "the candidate rule forgets the head's results", invariant: "I2",
    variant: patch(host => {
      const pick = host.pick.bind(host);
      host.pick = (record, digest) => pick({ ...record, results: undefined }, digest);
    }) },
  { name: "an admission does not charge the head", invariant: "I3",
    variant: patch(host => {
      const commit = host.commit.bind(host);
      host.commit = (projectId, next) => {
        const prev = host.slots.get(projectId)?.record;
        if (prev?.running || !next.running) return commit(projectId, next);
        const { attempts: _attempts, ...rest } = next;
        return commit(projectId, prev?.attempts ? { ...rest, attempts: prev.attempts } : rest);
      };
    }) },
  { name: "removal trusts any clean census, also for an earlier process's recording entry of the same boot", invariant: "I4",
    variant: patch(host => {
      host.removable = (_projectId, _entry, result) => result.ok && result.findings.length === 0;
    }) },
  { name: "removal ignores what the census found", invariant: "I4",
    variant: patch(host => {
      const removable = host.removable.bind(host);
      host.removable = (projectId, entry, result) => result.ok && removable(projectId, entry, { ok: true, findings: [] });
    }) },
  { name: "recovery takes an anchor for the entries an earlier host process left", invariant: "I4",
    variant: patch(host => {
      const load = host.load.bind(host);
      host.load = projectId => {
        load(projectId);
        const record = host.slots.get(projectId)?.record;
        for (const entry of [...(record?.retiring ?? []), ...(record?.running ? [record.running] : [])]) void anchorNow(host, projectId, entry).catch(() => undefined);
      };
    }) },
  { name: "an anchored process is matched by its pid only", invariant: "I4",
    variant: patch(host => {
      const processes = host.ports.processes;
      const byPid = async (earlier: EarlierProcesses | undefined) => earlier === undefined || earlier === "all" ? earlier
        : Promise.all(earlier.map(async item => ({ pid: item.pid, start: await processes.start(item.pid) ?? item.start })));
      host.ports.processes = { ...processes, census: async (witness, directory, prefix, earlier) => processes.census(witness, directory, prefix, await byPid(earlier)) };
    }) },
  { name: "an offered notice counts as told", invariant: "I5",
    variant: patch(host => {
      const notices = host.notices.bind(host);
      host.notices = () => {
        const offered = notices();
        for (const notice of offered) {
          const record = host.slots.get(notice.projectId)?.record;
          if (record) host.commit(notice.projectId, { ...record, told: { notice: notice.notice, outcome: notice.outcome } });
        }
        return offered;
      };
    }) },
  { name: "a notice is due whenever health's generation moved past what the owner was told", invariant: "I6",
    variant: patch(host => {
      const offer = host.offer.bind(host);
      host.offer = (projectId, slot, now) => {
        const record = slot.record;
        if (!record || (record.notice ?? 0) <= (record.told?.notice ?? 0)) return offer(projectId, slot, now);
        const told = { notice: record.told?.notice ?? 0, outcome: outcomeOf(record.health) === "passed" ? "failed" as const : "passed" as const };
        return offer(projectId, { record: { ...record, told } }, now);
      };
    }) },
  { name: "health takes the last result in record order instead of the most recently observed head", invariant: "I7",
    variant: patch(host => {
      host.settled = (projectId, record) => {
        const team = host.config.projects.find(project => project.id === projectId)?.team;
        if (!team) return record;
        const digest = checksDigest(team);
        const best = record.results?.filter(result => result.checks === digest).at(-1);
        const { health: _health, ...rest } = record;
        const next: MainCheckRecord = best ? { ...rest, health: best } : rest;
        return outcomeOf(best) === outcomeOf(record.health) ? next : { ...next, notice: (record.notice ?? 0) + 1 };
      };
    }) },
  { name: "an absent health counts as passed at the offer (the notice rule before the amendment)", invariant: "I10",
    variant: patch(host => {
      const offer = host.offer.bind(host);
      host.offer = (projectId, slot, now) => {
        const record = slot.record;
        if (!record || record.health || record.told?.outcome !== "failed") return offer(projectId, slot, now);
        const at = new Date(now).toISOString();
        const passed: CheckSummary = { head: record.observed?.head ?? "0".repeat(40), checks: "0".repeat(64), observedAt: at, outcome: "passed", finishedAt: at, expected: 0 };
        return offer(projectId, { record: { ...record, health: passed } }, now);
      };
    }) },
  { name: "the halt is never read", invariant: "I8",
    variant: patch(host => {
      host.halted = () => false;
    }) },
  { name: "a running check does not poll the halt; only the read before each command sees it", invariant: "I8",
    variant: patch(host => {
      host.pollHalt = () => undefined;
    }) },
  { name: "a check stopped by a halt is recorded as stopped by the host", invariant: "I8",
    variant: patch(host => {
      const stop = host.stop.bind(host);
      host.stop = (active, reason) => stop(active, reason === "halt" ? "host-stop" : reason);
    }) },
  { name: "the copy is not checked after each command (one instance's assertClean port)", invariant: "I9",
    variant: patch(host => {
      host.ports.assertClean = async () => undefined;
    }) },
];

for (const mutation of MUTATIONS) {
  test(`the simulator catches a mutant: ${mutation.name} (${mutation.invariant})`, { skip: ONLY !== undefined && "MAIN_CHECK_SIM_SEED reruns one corpus seed" }, async t => {
    const violation = await sweep(SEEDS, {}, mutation.variant);
    assert.ok(violation, `none of ${SEEDS.length} seeds caught it`);
    assert.match(violation.message, new RegExp(`: ${mutation.invariant}: `), `caught by another invariant first: ${violation.message}`);
    t.diagnostic(`caught at ${violation.message.split("; rerun")[0]}`);
  });
}
