import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import type { EvidenceTx } from "../packages/host/src/evidence/types.js";
import type { AppliedScan } from "../packages/host/src/outcome-scan.js";
import { applyScan, type RecordedScanSignal } from "../packages/host/src/outcome-signals.js";
import { outcomeModule, readScanState, writeSummary } from "../packages/host/src/outcome-store.js";
import { CiSignalIngest } from "../packages/host/src/signals/ci-ingest.js";
import type { CiReport, CiResponse, SignedReport } from "../packages/host/src/signals/ci-report.js";
import { SignalService } from "../packages/host/src/signals/service.js";
import { rand, type Rand } from "./outcome-sim-script.js";

const count = Number(process.env.CI_SIGNAL_SIM_SEEDS ?? 2);
const start = Number(process.env.CI_SIGNAL_SIM_BASE ?? 1);
const only = process.env.CI_SIGNAL_SIM_SEED;
const seeds = only === undefined ? Array.from({ length: count }, (_, i) => start + i) : [Number(only)];
assert.ok(seeds.length && seeds.every(Number.isSafeInteger), "CI_SIGNAL_SIM_SEED, CI_SIGNAL_SIM_BASE and CI_SIGNAL_SIM_SEEDS take integers");

const mutants = [
  ["B1", "C1", "cancelled counts as failure"],
  ["B2", "C2", "older heads pass currency"],
  ["B3", "C3", "later attempts bypass the revision limit"],
  ["B4", "C4", "a held check can record"],
  ["B5", "C4", "superseded success resets the streak"],
  ["B6", "C5", "cooldown is disabled"],
  ["B7", "C6", "the body supplies the run"],
  ["B8", "C7", "signature verification is skipped"],
  ["B9", "C8", "the signal commits before its CI state"],
  ["B10", "C10", "the attempt key omits the check name"],
  ["B11", "C6", "an unknown head records without attribution"],
] as const;
type Mutant = typeof mutants[number][0];
type Fault = "before" | "within" | "after";
type Conclusion = CiReport["conclusion"];
const conclusions: Conclusion[] = ["failure", "success", "cancelled", "timed_out", "skipped", "neutral", "stale",
  "startup_failure", "action_required", "error", "superseded"];
const projectId = "alpha";
const repository = "example/alpha";
const workflow = "verify";
const checks = ["lint", "build"];
const enrollmentSha256 = "a".repeat(64);
const source = { mode: "github" as const, repository, baseBranch: "release/" + "b".repeat(247) };
const minute = 60_000;
const sha = (n: number) => n.toString(16).padStart(40, "0");
const uuid = (n: number) => "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
const stateTables = ["ci_checks", "ci_revisions", "ci_attempts", "ci_resets", "ci_base_commits", "ci_heads", "project_signals", "project_signal_keys"];
type Wire = { report: CiReport & { runId?: string }; input: SignedReport; badSignature: boolean };
type Terminal = { wire: Wire; body: Extract<CiResponse, { status: 200 }>["body"] };
type Specimen = {
  conclusion?: Conclusion; check?: string; commit?: string; attempt?: number; signature?: "wrong" | "stale";
  producer?: string; digest?: string; runId?: string;
};

class FaultStore extends EvidenceStore {
  fault?: Fault;
  override tryWrite(fn: (tx: EvidenceTx) => void) {
    if (this.fault !== "before" && this.fault !== "after") return super.tryWrite(fn);
    const fault = this.fault;
    this.fault = undefined;
    return super.tryWrite(tx => {
      if (fault === "after") fn(tx);
      throw new Error(fault + " write");
    });
  }
}

function recorder(sim: Simulation): Pick<SignalService, "recordAll"> {
  return {
    recordAll(inputs, options) {
      const { store, signals, variant, delivery } = sim;
      if (variant === "B7" && delivery?.report.runId) {
        inputs = inputs.map(input => ({ ...input, runId: delivery.report.runId }));
      }
      if (variant === "B10" && delivery) {
        const { input: { producer }, report } = delivery;
        const parts = [producer, report.enrollmentSha256 ?? "", report.repository, report.ref, report.headSha,
          report.workflow, String(report.executionAttempt)];
        const key = "ci1:" + createHash("sha256").update(parts.join("\0")).digest("hex");
        inputs = inputs.map(input => ({ ...input, key }));
      }
      const split = variant === "B9";
      const within = (tx: EvidenceTx, results: ReturnType<SignalService["recordAll"]>) => {
        if (split && store.fault === "within") {
          store.fault = undefined;
          throw new Error("between commits");
        }
        options?.within?.(tx, results);
        if (store.fault === "within") {
          store.fault = undefined;
          throw new Error("before commit");
        }
      };
      if (!split) return signals.recordAll(inputs, { within });
      const results = signals.recordAll(inputs);
      if (results.some(item => item.recorded)) store.tryWrite(tx => within(tx, results));
      return results;
    },
  };
}

function attemptId(name: string, commit: string, attempt: number, conclusion: Conclusion) {
  return JSON.stringify([name, commit, attempt, conclusion]);
}

class Simulation {
  readonly seed: number;
  readonly r: Rand;
  readonly variant?: Mutant;
  readonly root = mkdtempSync(join(tmpdir(), "ci-signals-"));
  readonly vaultKey = randomBytes(32);
  readonly secret = randomBytes(32);
  readonly secretFile = join(this.root, "producer.key");
  readonly known = new Set<string>();
  readonly landings = new Map<string, string[]>();
  readonly byRevision = new Map<string, string>();
  readonly streaks = new Map<string, number>();
  readonly last = new Map<string, number>();
  readonly lastId = new Map<string, string>();
  readonly resets = new Set<string>();
  readonly terminal = new Map<string, Terminal>();
  readonly ids = new Set<string>();
  store!: FaultStore;
  signals!: SignalService;
  ingest!: CiSignalIngest;
  delivery?: Wire;
  now = Date.parse("2026-01-01T10:00:00Z");
  step = 0;
  head = "";
  serial = 0;
  cursor = 0;
  pending?: string;
  where = "";

  constructor(seed: number, variant?: Mutant) {
    this.seed = seed;
    this.r = rand(seed);
    this.variant = variant;
    writeFileSync(this.secretFile, this.secret, { mode: 0o600 });
    this.open();
  }

  open(names = checks, prepare?: (store: FaultStore) => void) {
    this.store?.close();
    this.store = new FaultStore({ databasePath: evidenceDatabasePath(this.root), vaultKey: this.vaultKey });
    const now = () => this.now;
    this.signals = new SignalService({ store: this.store, now });
    prepare?.(this.store);
    this.ingest = new CiSignalIngest({
      store: this.store, now, source: () => source, signals: recorder(this),
      config: {
        projects: [{ id: projectId, name: "Example", path: join(this.root, "project"), source }],
        ciSignals: {
          allowSameIdentity: true, minGapMinutes: this.variant === "B6" ? 0 : 30,
          projects: [{ projectId, checks: names.map(checkName => ({ workflow, checkName })),
            producers: [{ id: "worker", secretFile: this.secretFile, enrollmentSha256 }] }],
        },
      },
    });
  }

  close() {
    this.store.close();
    rmSync(this.root, { recursive: true, force: true });
  }

  stepName(name: string) {
    this.where = " seed " + this.seed + " step " + (++this.step) + " " + name;
  }

  require(invariant: string, holds: unknown, detail: string) {
    if (!holds) throw new Error(invariant + this.where + ": " + detail);
  }

  snapshot(tables = [...stateTables, "ci_reports"]) {
    return this.store.read(db => JSON.stringify(tables.map(table => db.all("SELECT * FROM " + table))));
  }

  check(wire?: Wire, response?: CiResponse, before?: string, expected = false) {
    const added = this.signals.reader().after(projectId, this.cursor);
    for (const signal of added) {
      const report = wire?.report;
      this.require("C1", signal.kind === "ci-failure" && report?.conclusion === "failure" && report.failureClass === "check-failed",
        "a nonfailure recorded");
      const commit = signal.commit!;
      const runs = this.landings.get(commit) ?? [];
      this.require("C6", signal.runId === runs[0] && (runs.length > 1
        ? signal.kind === "ci-failure" && isDeepStrictEqual(signal.runIds, runs)
        : !("runIds" in signal)), "landing attribution differs");
      this.require("C2", this.known.has(commit) && commit === this.head && commit === report?.headSha, "wrong base head");
      const check = signal.checkName!;
      const revision = check + "/" + commit;
      this.require("C3", !this.byRevision.has(revision), "revision recorded twice");
      const streak = (this.streaks.get(check) ?? 0) + 1;
      this.require("C4", streak <= 3, "check recorded a fourth failure");
      const last = this.last.get(check);
      this.require("C5", last === undefined || this.now - last >= 30 * minute, "cooldown did not hold");
      this.require("C5", Date.parse(signal.at) === this.now, "wrong host time");
      this.byRevision.set(revision, signal.id);
      this.streaks.set(check, streak);
      this.last.set(check, this.now);
      this.lastId.set(check, signal.id);
      this.ids.add(signal.id);
      this.cursor = signal.seq;
    }
    if (before !== undefined) {
      this.require("C7", this.snapshot() === before, "a refused report changed evidence");
      this.require("C7", response && [400, 401, 403, 429].includes(response.status), "an early refusal passed");
    }
    this.store.read(db => {
      const revisions = db.all<{ signal_id: string }>("SELECT signal_id FROM ci_revisions");
      const signals = db.all<{ signal_id: string }>("SELECT signal_id FROM project_signals WHERE kind='ci-failure'");
      for (const rows of [revisions, signals]) {
        this.require("C8", rows.length === this.ids.size && new Set(rows.map(row => row.signal_id)).size === this.ids.size
          && rows.every(row => this.ids.has(row.signal_id)), "signal and revision IDs differ");
      }
      const rows = db.all<{ check_ref: string; streak: number; held_at: string | null; sealed: string }>("SELECT * FROM ci_checks");
      const found = new Set<string>();
      for (const row of rows) {
        const payload = db.open<{ checkName: string; lastSignalId: string }>("ci_checks", row.check_ref, row.sealed);
        const name = payload.checkName;
        found.add(name);
        const streak = this.streaks.get(name) ?? 0;
        if (wire?.report.conclusion === "success" && wire.report.headSha !== this.head)
          this.require("C4", row.streak === streak, "an old success reset the streak");
        this.require("C8", row.streak === streak && !!row.held_at === (streak >= 3) && this.lastId.get(name) === payload.lastSignalId,
          "streak, hold or last signal differs");
      }
      this.require("C8", [...this.last.keys()].every(name => found.has(name)), "check state lost");
    });
    if (expected) this.require("C10", added.length === 1 && response?.status === 200 && response.body.outcome === "recorded"
      && response.body.signalId === added[0].id && added[0].workflow === workflow && added[0].checkName === wire?.report.checkName
      && added[0].branch === source.baseBranch, "eligible failure did not record its signal");
    else this.require("C8", added.length === 0, "unexpected signal");
  }

  scan(n = this.r.int(1, 3), run: string | undefined = this.r.chance(0.25) ? "run-" + this.r.int(1, 3) : undefined,
    continuous = this.r.chance(0.95)) {
    this.stepName("scan");
    const commits = Array.from({ length: n }, () => ({ id: sha(++this.serial), tree: sha(this.serial + 10000), parents: [sha(this.serial - 1)] }));
    if (!continuous) this.known.clear();
    this.head = commits.at(-1)!.id;
    for (const { id } of commits) this.known.add(id);
    if (run) this.landings.set(this.head, [run]);
    const scan: AppliedScan = { projectId, head: this.head, continuous, commits, reverts: [],
      landings: run ? [{ commit: this.head, runId: run, position: n - 1, method: "merge-commit" }] : [],
      recorded: run ? [{ kind: "landing", commit: this.head, runId: run, signalId: uuid(this.serial) }] : [] };
    this.ingest.observe(scan);
    this.check();
  }

  advance(minutes: number) {
    this.stepName("advance");
    this.now += minutes * minute;
    this.check();
  }

  restart() {
    this.stepName("restart");
    this.open();
    this.check();
  }

  reset(name: string, requestId = uuid(this.step + 1)) {
    this.stepName("reset");
    const result = this.ingest.reset(projectId, { workflow, checkName: name, requestId });
    this.require("C8", result.status === 200, "reset failed");
    if (!this.resets.has(requestId)) this.streaks.set(name, 0);
    this.resets.add(requestId);
    this.check();
  }

  fault(check: string, fault: Fault) {
    this.stepName("fault " + fault);
    this.store.fault = fault;
    this.pending = check;
    this.check();
  }

  sign(report: Wire["report"], producer: string, timestamp: string, badSignature = false): SignedReport {
    const raw = Buffer.from(JSON.stringify(report));
    const hash = createHash("sha256").update(raw).digest("hex");
    const message = ["infinite-ci-v1", producer, timestamp, hash].join("\n");
    const signature = createHmac("sha256", badSignature ? this.vaultKey : this.secret).update(message).digest("hex");
    return { raw, producer, timestamp, signature: "v1=" + signature };
  }

  make(options: Specimen): Wire {
    const conclusion = options.conclusion ?? "failure";
    const completedAt = Math.floor(this.now / 1000);
    const report: Wire["report"] = { projectId, workflow, repository, v: 1, reportId: uuid(this.step + 1), ref: "refs/heads/" + source.baseBranch,
      headSha: options.commit ?? this.head, checkName: options.check ?? checks[0], executionAttempt: options.attempt ?? 1,
      conclusion, enrollmentSha256: options.digest ?? enrollmentSha256, completedAt,
      ...(conclusion === "failure" ? { failureClass: "check-failed" as const } : {}), ...(options.runId ? { runId: options.runId } : {}) };
    const badSignature = options.signature === "wrong";
    const timestamp = String(completedAt - (options.signature === "stale" ? 301 : 0));
    return { report, input: this.sign(report, options.producer ?? "worker", timestamp, badSignature), badSignature };
  }

  eligible(check: string, attempt = 1) {
    const last = this.last.get(check);
    return !this.terminal.has(attemptId(check, this.head, attempt, "failure"))
      && !this.byRevision.has(check + "/" + this.head) && (this.streaks.get(check) ?? 0) < 3
      && (last === undefined || this.now - last >= 30 * minute);
  }

  submit(wire: Wire) {
    const { input, report } = wire;
    const { headSha, conclusion, checkName } = report;
    const sign = (body: CiReport) => this.sign(body, input.producer, input.timestamp);
    const older = this.known.has(headSha) && headSha !== this.head;
    this.delivery = wire;
    try {
      if (this.variant === "B1" && conclusion === "cancelled") {
        const original = this.ingest.report(input);
        if (original.status !== 200 || original.body.outcome !== "ignored") return original;
        return this.ingest.report(sign({ ...report, conclusion: "failure", failureClass: "check-failed" }));
      }
      if ((this.variant === "B2" && older && conclusion === "failure")
        || (this.variant === "B5" && older && conclusion === "success")
        || (this.variant === "B11" && !this.known.has(headSha) && this.landings.has(headSha))) {
        this.ingest.observe({ projectId, head: headSha, continuous: true, commits: [], landings: [], recorded: [], reverts: [] });
      }
      if (this.variant === "B3" && report.executionAttempt > 1) {
        const id = this.byRevision.get(checkName + "/" + headSha);
        if (id) this.store.write(tx => tx.run("DELETE FROM ci_revisions WHERE signal_id=?", id));
      }
      if (this.variant === "B4" && conclusion === "failure" && this.streaks.get(checkName) === 3) {
        this.store.write(tx => tx.run("UPDATE ci_checks SET held_at=NULL, streak=0 WHERE held_at IS NOT NULL"));
      }
      if (this.variant === "B7" && report.runId) {
        const { runId: _, ...body } = report;
        return this.ingest.report(sign(body));
      }
      if (this.variant === "B8" && wire.badSignature) return this.ingest.report(sign(report));
      return this.ingest.report(input);
    } finally { this.delivery = undefined; }
  }

  deliver(wire: Wire, replay = false) {
    this.stepName(replay ? "redeliver" : "report");
    const { input, report } = wire;
    const { checkName, headSha, executionAttempt, conclusion } = report;
    const denied = wire.badSignature || Math.abs(this.now / 1000 - Number(input.timestamp)) > 300 || input.producer !== "worker"
      || report.runId !== undefined || report.enrollmentSha256 !== enrollmentSha256 || !checks.includes(checkName);
    const id = attemptId(checkName, headSha, executionAttempt, conclusion);
    const prior = !denied && this.known.has(headSha) ? this.terminal.get(id) : undefined;
    const before = denied ? this.snapshot() : undefined;
    const state = prior && this.snapshot(stateTables);
    const fault = this.store.fault;
    const current = !denied && headSha === this.head;
    const expected = current && conclusion === "failure" && this.eligible(checkName, executionAttempt) && !fault;
    const response = this.submit(wire);
    if (prior) {
      this.require("C9", response.status === 200 && isDeepStrictEqual(response.body, prior.body), "redelivery changed the decision");
      this.require("C9", state === this.snapshot(stateTables), "redelivery changed durable state");
    } else if (current && conclusion === "success") {
      this.require("C4", response.status === 200 && response.body.outcome === "cleared", "success did not clear");
      this.streaks.set(checkName, 0);
    }
    this.check(wire, response, before, expected);
    if (!denied && !fault && !expected && !prior) {
      if (!["failure", "success"].includes(conclusion)) {
        assert.deepEqual(response, { status: 200, body: { outcome: "ignored", reason: "not-terminal-failure" } }, this.where);
      } else if (!this.known.has(headSha)) {
        assert.deepEqual(response, { status: 409, body: { code: "revision-unknown", retryAfterSeconds: 60 } }, this.where);
      } else if (!current) {
        assert.deepEqual(response, { status: 200, body: { outcome: "ignored", reason: "superseded" } }, this.where);
      } else if (conclusion === "failure") {
        if (this.byRevision.has(checkName + "/" + this.head)) {
          assert.deepEqual(response, { status: 200, body: { outcome: "suppressed", reason: "revision-recorded" } }, this.where);
        } else if (this.streaks.get(checkName) === 3) {
          assert.deepEqual(response, { status: 200, body: { outcome: "suppressed", reason: "streak-limit" } }, this.where);
        } else {
          const seconds = (this.last.get(checkName)! + 30 * minute - this.now) / 1000;
          assert.deepEqual(response, { status: 429, body: { code: "cooldown", retryAfterSeconds: seconds } }, this.where);
        }
      }
    }
    if (!prior && response.status === 200 && (response.body.outcome !== "ignored" || response.body.reason === "superseded")) {
      const body = response.body.outcome === "recorded" ? { outcome: "duplicate" as const, signalId: response.body.signalId } : response.body;
      this.terminal.set(id, { wire, body });
    }
    if (fault) this.require("C8", this.store.fault === undefined && response.status === 503, "a write fault did not roll back");
    this.pending = undefined;
    return wire;
  }

  report(options: Specimen = {}) { return this.deliver(this.make(options)); }

  retry(wire: Wire) {
    const input = this.sign(wire.report, wire.input.producer, String(Math.floor(this.now / 1000)));
    return this.deliver({ ...wire, input }, true);
  }

  opening() {
    this.scan(2, "run-1", false);
    this.report({ signature: "wrong" });
    this.report({ runId: "run-3" });
    this.report({ conclusion: "cancelled" });
    this.report({ commit: sha(1) });
    this.landings.set(sha(3), ["run-2"]);
    const early = this.report({ commit: sha(3) });
    const cleared = this.report({ conclusion: "success" });
    const first = this.report();
    this.report({ check: "build" });
    this.deliver(first, true);
    this.restart();
    this.deliver(cleared, true);
    this.scan(1, "run-2", true);
    this.deliver(early, true);
    this.advance(-5);
    this.report();
    this.advance(35);
    this.retry(early);
    this.advance(30);
    const revision = this.report({ attempt: 2 });
    this.restart();
    this.deliver(revision, true);
    const previous = this.head;
    this.scan(1, "run-1", true);
    this.report();
    this.restart();
    this.report({ conclusion: "success", commit: previous });
    this.scan(1, "run-2", true);
    this.advance(30);
    const held = this.report();
    const receipt = uuid(9000);
    this.reset("lint", receipt);
    this.restart();
    this.deliver(held, true);
    this.fault("lint", "before");
    const retry = this.report({ attempt: 2 });
    this.fault("lint", "within");
    this.deliver(retry, true);
    this.restart();
    this.deliver(retry, true);
    this.deliver(held, true);
    this.reset("lint", receipt);
    this.report({ conclusion: "success" });
    this.scan(2, "run-1", false);
    this.report({ commit: previous });
  }

  randomStep() {
    if (this.pending) return void this.report({ check: this.pending });
    const r = this.r;
    const roll = r.int(1, 100);
    if (roll <= 16) return this.scan();
    if (roll <= 31) return this.advance(r.chance(0.15) ? -r.int(1, 10) : r.int(0, 90));
    if (roll <= 36) return this.reset(r.pick(checks));
    if (roll <= 39) return this.restart();
    if (roll <= 44) {
      const open = checks.filter(check => this.eligible(check));
      if (open.length) return this.fault(r.pick(open), r.chance(0.5) ? "within" : "before");
    }
    if (roll <= 53) {
      const candidates = [...this.terminal.values()].map(item => item.wire).filter(wire => this.known.has(wire.report.headSha)
        && Math.abs(this.now / 1000 - Number(wire.input.timestamp)) <= 300);
      if (candidates.length) return void this.deliver(r.pick(candidates), true);
    }
    const older = [...this.known].slice(0, -1);
    this.report({
      check: r.chance(0.9) ? r.pick(checks) : "unknown",
      commit: r.chance(0.7) ? this.head : older.length && r.chance(0.5) ? r.pick(older) : sha(100000 + this.step),
      conclusion: r.chance(0.55) ? "failure" : r.pick(conclusions),
      attempt: r.int(1, 3),
      signature: r.chance(0.88) ? undefined : r.chance(0.5) ? "wrong" : "stale",
      producer: r.chance(0.95) ? "worker" : "other",
      digest: r.chance(0.95) ? enrollmentSha256 : "e".repeat(64),
    });
  }
}

function simulate(seed: number, variant?: Mutant) {
  const sim = new Simulation(seed, variant);
  try {
    sim.opening();
    while (sim.step < 1500) sim.randomStep();
  } finally { sim.close(); }
}

test("CI ingestion keeps C1 through C10 across signed reports, scans, faults and restarts", t => {
  for (const seed of seeds) {
    t.diagnostic("CI_SIGNAL_SIM_SEED=" + seed + " steps=1500");
    simulate(seed);
  }
});

for (const [mutant, invariant, name] of mutants) {
  test(mutant + " " + name + " violates " + invariant, t => {
    const seed = seeds[0];
    t.diagnostic(mutant + " CI_SIGNAL_SIM_SEED=" + seed);
    assert.throws(() => simulate(seed, mutant), new RegExp(invariant + " seed " + seed + " step [0-9]+"));
  });
}

test("CI preserves C6 when a non-continuous scan lists a landing again without recording it", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.scan(2, "run-1", false);
  const landed = sim.head;
  sim.scan(1, "run-2", true);
  const displaced = sim.head;
  function relist(head: string, runId: string, landings: AppliedScan["landings"]) {
    sim.stepName("relist");
    sim.head = head;
    sim.known.clear();
    sim.known.add(head);
    sim.landings.set(head, [runId]);
    sim.ingest.observe({ projectId, head, continuous: false, commits: [{ id: head, tree: sha(10000), parents: [] }],
      landings, reverts: [], recorded: [] });
    sim.check();
  }
  relist(landed, "run-1", []);
  sim.restart();
  sim.report({ commit: displaced });
  sim.report();
  relist(displaced, "run-2", [{ commit: displaced, runId: "run-2", position: 0, method: "merge-commit" }]);
  sim.report({ check: "build" });
});

function scanner(store: FaultStore) {
  store.register(outcomeModule());
}

function viewedHead(sim: Simulation) {
  const view = sim.ingest.view(projectId);
  assert.ok(view?.enabled);
  return "head" in view ? view.head : undefined;
}

function persistScan(sim: Simulation, head: string, options: { runId?: string; runIds?: string[]; continuous?: boolean; oldest?: string; base?: typeof source } = {}): AppliedScan {
  sim.stepName("persist scan");
  const at = new Date(sim.now).toISOString();
  const { runIds = options.runId ? [options.runId] : [], continuous = false, oldest, base = source } = options;
  const landings: AppliedScan["landings"] = runIds.map(runId => ({ commit: head, runId, position: 0, method: "tree-equal" }));
  const recorded: RecordedScanSignal[] = [];
  const result = sim.store.write(tx => {
    const projectRef = tx.index("project", projectId);
    const prior = readScanState(tx, projectRef);
    for (const runId of runIds) writeSummary(tx, {
      runId, source: "live", projectRef, revision: 1, status: null, blockCode: null,
      flags: [], createdAt: at, settledAt: at, approvedAt: at, runDeletedAt: null,
      payload: { projectId, attempts: {}, rounds: { total: 0, attributed: 0, unattributed: 0, unknown: 0 } },
    });
    return applyScan(tx, {
      projectId, repository: base.repository, baseBranch: base.baseBranch, at, head, expectedSeq: prior?.seq ?? 0,
      commits: oldest ? 2 : 1,
      gap: !prior ? "first" : continuous ? null : "rewrite", ...(continuous ? { from: prior?.payload.head } : {}),
      ...(oldest ? { oldest } : {}),
      landings, reverts: [], holdDays: 30,
    }, recorded);
  });
  assert.equal(result.applied, true);
  assert.equal(recorded.length, runIds.length);
  sim.head = head;
  if (!continuous) sim.known.clear();
  if (oldest) sim.known.add(oldest);
  sim.known.add(head);
  if (runIds.length) sim.landings.set(head, [...runIds].sort());
  const commits = oldest ? [{ id: oldest, tree: sha(10001), parents: [] }, { id: head, tree: sha(10000), parents: [] }] : [{ id: head, tree: sha(10000), parents: [] }];
  return { projectId, head, continuous, commits, landings, reverts: [], recorded };
}

test("CI recovers an already scanned head and its landing when enabled", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.open(checks, store => {
    scanner(store);
    persistScan(sim, sha(1), { runId: "run-1" });
  });
  assert.ok(sim.store.read(db => db.get("SELECT 1 FROM ci_heads")));
  assert.equal(viewedHead(sim), sim.head);
  sim.report();
});

test("CI repairs a missed observation after admission and a stale owner view without another commit", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.open(checks, scanner);
  sim.ingest.observe(persistScan(sim, sha(1)));
  const landed = persistScan(sim, sha(2), { runId: "run-2", continuous: true });
  sim.store.fault = "before";
  sim.ingest.observe(landed);
  assert.equal(sim.store.fault, undefined);
  sim.report({ signature: "wrong" });
  sim.report({ check: "unknown" });
  sim.report();
  assert.equal(viewedHead(sim), landed.head);
  persistScan(sim, sha(3), { runId: "run-3" });
  assert.equal(viewedHead(sim), sim.head);
  sim.report({ check: "build" });
});

test("CI keeps prior and missed heads across continuous recovery and drops displaced heads after a rewrite", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.open(checks, scanner);
  const miss = (n: number, continuous: boolean) => {
    const scan = persistScan(sim, sha(n), { continuous });
    sim.store.fault = "after";
    sim.ingest.observe(scan);
    assert.equal(sim.store.fault, undefined);
  };
  sim.ingest.observe(persistScan(sim, sha(1)));
  miss(2, true);
  sim.report({ commit: sha(1) });
  assert.equal(viewedHead(sim), sha(2));
  miss(3, true);
  miss(4, true);
  sim.ingest.observe(persistScan(sim, sha(5), { continuous: true }));
  for (const n of [1, 2, 3, 4]) sim.report({ commit: sha(n), conclusion: "success" });
  miss(6, false);
  sim.open(checks, scanner);
  sim.report({ commit: sha(5) });
  sim.report({ commit: sha(1) });
  miss(7, false);
  sim.ingest.observe(persistScan(sim, sha(8), { continuous: true }));
  sim.report({ commit: sha(6) });
  sim.report({ commit: sha(7) });
  sim.ingest.observe(persistScan(sim, sha(9), { continuous: true }));
  miss(10, false);
  miss(9, false);
  sim.open(checks, scanner);
  sim.report({ commit: sha(8) });
  persistScan(sim, sha(11));
  persistScan(sim, sha(12), { continuous: true });
  sim.open(checks, store => { scanner(store); store.fault = "before"; });
  sim.ingest.observe(persistScan(sim, sha(13), { continuous: true }));
  sim.report({ commit: sha(9) });
  sim.report({ commit: sha(11) });
  sim.report({ commit: sha(12) });
  const twoCommit = persistScan(sim, sha(15), { continuous: true, oldest: sha(14) });
  sim.store.fault = "after";
  sim.ingest.observe(twoCommit);
  assert.equal(sim.store.fault, undefined);
  sim.report({ commit: sha(14), conclusion: "success" });
  sim.report({ commit: sha(13) });
  sim.report();
});

test("CI preserves both landed runs on a shared commit across a rewind and restart", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.open(checks, scanner);
  const scan = persistScan(sim, sha(2), { runIds: ["run-u", "run-r"] });
  sim.ingest.observe(scan);
  sim.report();
  sim.ingest.observe(persistScan(sim, sha(1)));
  sim.ingest.observe(persistScan(sim, sha(2), { continuous: true }));
  sim.open(checks, scanner);
  sim.store.write(tx => tx.run("UPDATE outcome_signals SET payload='unreadable' WHERE kind='landing'"));
  sim.report({ check: "build" });
  sim.open(checks, scanner);
  const failures = sim.signals.reader().after(projectId, 0);
  assert.equal(failures.length, 2);
  for (const signal of failures) {
    assert.ok(signal.kind === "ci-failure");
    assert.equal(signal.runId, "run-r");
    assert.deepEqual(signal.runIds, ["run-r", "run-u"]);
  }
});

test("CI merges landing and recorded run IDs and rejects invalid attribution in the signal inbox", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  const commit = sha(1);
  sim.head = commit;
  sim.known.add(commit);
  sim.landings.set(commit, ["run-r", "run-u"]);
  sim.ingest.observe({ projectId, head: commit, continuous: false, commits: [], reverts: [],
    landings: [{ commit, runId: "run-u", position: 0, method: "tree-equal" }],
    recorded: [{ kind: "landing", commit, runId: "run-r", signalId: uuid(1) }] });
  sim.restart();
  sim.report();
  const input = { kind: "ci-failure" as const, projectId, commit, key: "invalid", runId: "run-r" };
  for (const runIds of [[], ["run-r"], ["run-r", "run-r"], ["run-r", "run-a"], ["run-r", "run u"], ["run-s", "run-u"]]) {
    assert.deepEqual(sim.signals.record({ ...input, runIds }), { recorded: false, failure: "invalid" });
  }
  const [signal] = sim.signals.reader().after(projectId, 0);
  sim.store.write(tx => {
    const invalid = { ...input, key: signal.key, runIds: ["run-r", "run-r"] };
    tx.run("UPDATE project_signals SET sealed=? WHERE signal_id=?", tx.seal("project_signals", signal.id, invalid), signal.id);
  });
  sim.restart();
  assert.deepEqual(sim.signals.reader().after(projectId, 0), []);
});

test("CI refuses to recover a scanner head from another repository or branch", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  for (const base of [{ ...source, repository: "example/other" }, { ...source, baseBranch: "other" }]) {
    sim.open(checks, store => {
      scanner(store);
      persistScan(sim, sha(1), { base });
    });
    assert.equal(viewedHead(sim), undefined);
    assert.deepEqual(sim.ingest.report(sim.make({}).input), { status: 409, body: { code: "revision-unknown", retryAfterSeconds: 60 } });
    assert.equal(sim.store.read(db => db.get("SELECT 1 FROM ci_heads")), undefined);
  }
});

function rewind(sim: Simulation, runIds = ["run-1"]) {
  sim.open(checks, scanner);
  sim.ingest.observe(persistScan(sim, sha(2), { runIds }));
  sim.ingest.observe(persistScan(sim, sha(1)));
  sim.report({ commit: sha(2) });
  sim.open(checks, scanner);
}

for (const continuous of [false, true]) {
  const kind = continuous ? "continuous" : "discontinuous";
  test("CI restores C6 when a " + kind + " scan returns a landing after a rewind", t => {
    const sim = new Simulation(seeds[0]);
    t.after(() => sim.close());
    rewind(sim);
    sim.ingest.observe(persistScan(sim, sha(2), { continuous }));
    sim.store.write(tx => tx.run("UPDATE outcome_signals SET payload='unreadable' WHERE kind='landing'"));
    sim.report();
  });
}

for (const runIds of [["run-u"], ["run-u", "run-r"]]) {
  const name = runIds.length === 1 ? "CI refuses unreadable landing evidence and retries attribution after repair"
    : "CI waits for repair when only one landing on a shared commit is readable after a rewind";
  test(name, t => {
    const sim = new Simulation(seeds[0]);
    t.after(() => sim.close());
    rewind(sim, runIds);
    const original = sim.store.write(tx => {
      const row = tx.get<{ payload: string }>("SELECT payload FROM outcome_signals WHERE run_id='run-u' AND kind='landing'")!;
      tx.run("UPDATE outcome_signals SET payload='unreadable' WHERE run_id='run-u' AND kind='landing'");
      return row.payload;
    });
    sim.ingest.observe(persistScan(sim, sha(2), { continuous: true }));
    sim.open(checks, scanner);
    const wire = sim.make({});
    const before = sim.snapshot(stateTables);
    assert.deepEqual(sim.ingest.report(wire.input), { status: 503, body: { code: "attribution-unavailable" } });
    assert.equal(sim.snapshot(stateTables), before);
    sim.store.write(tx => tx.run("UPDATE outcome_signals SET payload=? WHERE run_id='run-u' AND kind='landing'", original));
    sim.deliver(wire, true);
  });
}

test("CI replays clears and both suppressions across holds, owner resets and restarts", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.open(checks, scanner);
  sim.ingest.observe(persistScan(sim, sha(1)));
  const cleared = sim.report({ conclusion: "success" });
  for (const n of [2, 3, 4]) {
    sim.ingest.observe(persistScan(sim, sha(n), { continuous: true }));
    sim.report();
    sim.advance(30);
  }
  sim.ingest.observe(persistScan(sim, sha(1)));
  sim.open(checks, scanner);
  sim.retry(cleared);
  assert.equal(sim.ingest.view(projectId)!.checks[0].held, true);
  const held = sim.report();
  sim.reset("lint");
  sim.open(checks, scanner);
  sim.deliver(held, true);
  sim.report({ attempt: 2 });
  const revision = sim.report({ attempt: 3 });
  sim.reset("lint");
  sim.open(checks, scanner);
  sim.deliver(revision, true);
  sim.deliver(held, true);
});

test("CI replays superseded attempts after a rewind and restart without clearing a newer hold", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.open(checks, scanner);
  sim.ingest.observe(persistScan(sim, sha(1)));
  sim.ingest.observe(persistScan(sim, sha(2), { continuous: true }));
  const success = sim.report({ commit: sha(1), conclusion: "success" });
  const failure = sim.report({ commit: sha(1) });
  sim.report();
  sim.advance(30);
  sim.ingest.observe(persistScan(sim, sha(3), { continuous: true }));
  sim.report();
  sim.advance(30);
  sim.ingest.observe(persistScan(sim, sha(1)));
  sim.report({ attempt: 2 });
  assert.equal(sim.ingest.view(projectId)!.checks[0].held, true);
  sim.open(checks, scanner);
  const before = sim.snapshot();
  sim.retry(success);
  sim.retry(failure);
  assert.equal(sim.snapshot(), before);
  assert.equal(sim.ingest.view(projectId)!.checks[0].held, true);
});

test("C9 detects a lost success receipt that lets a replay clear a newer streak", t => {
  const seed = seeds[0];
  t.diagnostic("CI_SIGNAL_SIM_SEED=" + seed);
  const sim = new Simulation(seed);
  t.after(() => sim.close());
  sim.scan(1);
  const cleared = sim.report({ conclusion: "success" });
  sim.report({ attempt: 2 });
  sim.store.write(tx => tx.run("DELETE FROM ci_attempts"));
  assert.throws(() => sim.deliver(cleared, true), new RegExp("C9 seed " + seed + " step [0-9]+ redeliver: redelivery changed durable state"));
});

test("CI keeps a suppression for 30 days after the attempt even when its revision expires", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.scan(1);
  sim.report();
  sim.advance(1);
  const suppressed = sim.report({ attempt: 2 });
  sim.reset("lint");
  sim.now += 30 * 24 * 60 * minute;
  sim.signals.sweep();
  sim.ingest.sweep();
  sim.open();
  assert.equal(sim.store.read(db => db.get("SELECT 1 FROM ci_revisions")), undefined);
  const input = sim.sign(suppressed.report, suppressed.input.producer, String(sim.now / 1000));
  const before = sim.snapshot(stateTables);
  assert.deepEqual(sim.ingest.report(input), { status: 200, body: { outcome: "suppressed", reason: "revision-recorded" } });
  assert.equal(sim.snapshot(stateTables), before);
  sim.now += minute;
  sim.ingest.sweep();
  assert.equal(sim.store.read(db => db.get("SELECT 1 FROM ci_attempts")), undefined);
  const result = sim.ingest.report(input);
  assert.ok(result.status === 200 && result.body.outcome === "recorded");
});

test("CI rolls back attempt receipts with the streak and maximum attempt on a write fault", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.scan(2);
  sim.report();
  for (const wire of [sim.make({ attempt: 2 }), sim.make({ conclusion: "success", attempt: 3 }), sim.make({ commit: sha(1) })]) {
    const before = sim.snapshot(stateTables);
    sim.store.fault = "after";
    assert.deepEqual(sim.ingest.report(wire.input), { status: 503, body: { code: "evidence-unavailable" } });
    sim.restart();
    assert.equal(sim.snapshot(stateTables), before);
    sim.deliver(wire, true);
  }
  assert.equal(sim.store.read(db => db.get<{ max_attempt: number }>("SELECT max_attempt FROM ci_revisions")?.max_attempt), 2);
  assert.equal(sim.store.read(db => db.all("SELECT attempt_ref FROM ci_attempts").length), 3);
});

test("CI upgrades version 1 without losing recorded failures or their streaks", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.scan(1);
  const failure = sim.report();
  sim.store.write(tx => {
    tx.exec("DROP TABLE ci_attempts");
    tx.run("UPDATE schema_modules SET version=1, read_version=1 WHERE name='ci-signals'");
  });
  sim.restart();
  sim.deliver(failure, true);
  const suppressed = sim.report({ attempt: 2 });
  sim.restart();
  sim.deliver(suppressed, true);
  assert.equal(sim.store.read(db => db.all("SELECT attempt_ref FROM ci_attempts").length), 1);
});

test("CI retries failed startup retention before accepting a report without a restart", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.scan(1, "run-1", false);
  sim.report({ check: "build" });
  sim.open(["lint"], store => { store.fault = "before"; });
  assert.equal(sim.store.fault, undefined);
  const input = sim.make({ check: "lint" }).input;
  sim.store.fault = "before";
  assert.deepEqual(sim.ingest.report(input), { status: 503, body: { code: "evidence-unavailable" } });
  assert.equal(sim.store.fault, undefined);
  assert.equal(sim.store.read(db => db.all("SELECT * FROM ci_checks").length), 1);
  const result = sim.ingest.report(input);
  assert.ok(result.status === 200 && result.body.outcome === "recorded");
  assert.deepEqual(sim.ingest.view(projectId)!.recent.map(entry => entry.checkName), ["lint"]);
  assert.equal(sim.store.read(db => db.all("SELECT * FROM ci_checks").length), 1);
});

test("CI admission rate limits before authentication and refills on the host clock", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  const warn = t.mock.method(console, "warn", () => {});
  const bad = sim.make({ signature: "wrong", commit: sha(1) }).input;
  for (let i = 0; i < 120; i++) assert.equal(sim.ingest.report(bad).status, 401);
  assert.equal(warn.mock.callCount(), 1);
  const valid = sim.make({ commit: sha(1) }).input;
  assert.deepEqual(sim.ingest.report(valid), { status: 429, body: { code: "rate-limited", retryAfterSeconds: 1 } });
  sim.now += 500;
  assert.equal(sim.ingest.report(valid).status, 409);
  sim.now += 60 * minute;
  assert.equal(sim.ingest.report(sim.make({ signature: "wrong", commit: sha(1) }).input).status, 401);
  assert.equal(warn.mock.callCount(), 2);
});

test("CI retention drops removed checks and expires attempt receipts while preserving configured holds", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.scan(2, "run-1", false);
  sim.reset("lint");
  sim.report({ check: "build" });
  sim.report({ check: "build", conclusion: "success" });
  sim.report({ check: "build", commit: sha(1) });
  sim.report({ commit: sha(1), conclusion: "success" });
  sim.report();
  sim.report({ attempt: 2 });
  for (let n = 0; n < 2; n++) {
    sim.advance(30);
    sim.scan(1);
    sim.report();
  }
  const attempts = () => sim.store.read(db => db.all("SELECT attempt_ref FROM ci_attempts").length);
  assert.equal(attempts(), 4);
  sim.open(["lint"]);
  assert.equal(attempts(), 2);
  const view = sim.ingest.view(projectId)!;
  assert.equal(view.checks.length, 1);
  assert.equal(view.checks[0].held, true);
  assert.equal(view.recent.length, 5);
  assert.ok(view.recent.every(entry => entry.checkName === "lint"));
  sim.now += 31 * 24 * 60 * minute;
  sim.signals.sweep();
  sim.ingest.sweep();
  assert.equal(sim.ingest.view(projectId)!.checks[0].held, true);
  for (const table of ["ci_revisions", "ci_reports", "ci_resets", "ci_attempts", "project_signals", "project_signal_keys"]) {
    assert.equal(sim.store.read(db => db.get("SELECT 1 FROM " + table)), undefined, table);
  }
});

test("CI ingestion refuses missing attribution, an evicted signal and an unavailable store", t => {
  const sim = new Simulation(seeds[0]);
  t.after(() => sim.close());
  sim.scan(1, "run-1", false);
  const input = sim.make({}).input;
  sim.store.write(tx => tx.run("UPDATE ci_base_commits SET sealed='unreadable'"));
  assert.deepEqual(sim.ingest.report(input), { status: 503, body: { code: "attribution-unavailable" } });
  assert.equal(sim.signals.head(), 0);
  sim.scan(1, "run-2", false);
  const recorded = sim.report();
  sim.scan(1, "run-3", true);
  sim.retry(recorded);
  sim.store.write(tx => tx.run("DELETE FROM project_signals"));
  assert.deepEqual(sim.ingest.report(recorded.input), { status: 410, body: { code: "signal-gone" } });
  sim.store.close();
  assert.deepEqual(sim.ingest.report(recorded.input), { status: 503, body: { code: "evidence-unavailable" } });
  assert.equal(sim.ingest.view(projectId), undefined);
});
