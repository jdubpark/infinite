import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type test from "node:test";
import { type CensusResult, type HostProcesses, newWitness } from "../../packages/host/src/process-census.js";
import type { TeamRun } from "../../packages/host/src/team-types.js";
import { CommandStopUnconfirmed, TeamError } from "../../packages/host/src/team-workspace.js";
import type { TeamService } from "../../packages/host/src/teams.js";
import { bump, type Counts, type Rand, rand } from "../outcome-sim-script.js";
import { Host, RERUN, type Variant, Violation } from "./team-run-sim.js";
import { schedulerFixture } from "./team-scheduler.js";
import { until } from "./verdict-goals.js";

type Processes = "running" | "unknown" | "ended";
type Stored = { run: TeamRun; halt?: string; pending?: { id: string; kind: string; recording?: true; failure?: { code: string; reason: string } } };
type Internals = {
  records: Map<string, Stored>;
  enqueue(id: string, task: () => void): Promise<void>;
  operation(stored: Stored, kind: string, perform: (signal: AbortSignal) => Promise<void>, complete: () => void): void;
  save(stored: Stored): void;
  step(stored: Stored): Promise<void>;
};
type PreparationVariant = Variant & { blind?: true };

const STEPS_PER_SEED = 18;
const RETRIED: ReadonlySet<string> = new Set(["members-stopping", "team-command-running"]);
const STEPS = ["prepare", "pause", "end", "processes", "advance", "pass", "resume", "state", "restart"] as const;
const WEIGHTS: Readonly<Record<typeof STEPS[number], number>> = { prepare: 20, pause: 18, end: 14, processes: 12, advance: 8, pass: 12, resume: 18, state: 8, restart: 8 };
const FAILURES = [() => new TeamError(409, "workspace-operation-failed", "A team Git operation failed."), () => new TeamError(409, "team-setup-failed", "A setup command failed."),
  () => new CommandStopUnconfirmed(""), () => new Error("The operation was aborted.")];

class PreparationSim {
  private readonly r: Rand;
  private readonly host: Host;
  private readonly id: string;
  private clock = Date.parse("2026-11-13T10:00:00.000Z");
  private truth: Processes = "ended";
  private survivor = false;
  private command?: { signal: AbortSignal; end(error?: Error): void };
  private seen?: string;
  private readonly settled = new Set<string>();
  private where = "setup";

  constructor(private readonly seed: number, private readonly f: ReturnType<typeof schedulerFixture>, private readonly counts: Counts, variant: PreparationVariant) {
    this.r = rand(seed);
    this.id = f.run.id;
    const census = async (): Promise<CensusResult> => variant.blind || this.truth === "ended" ? { ok: true, findings: [] }
      : this.truth === "running" ? { ok: true, findings: [{ pid: 101, reason: "recorded-group" }] } : { ok: false, problem: "prefix-unsupported" };
    const table = async () => {
      if (this.survivor) { this.survivor = false; this.truth = "ended"; }
      return { boot: newWitness().boot, rows: [] };
    };
    const processes: HostProcesses = { table, start: async () => "test-start", census };
    this.host = new Host(f, { ...variant, world: { now: () => this.clock, processes } }, counts);
  }

  private fail(invariant: string, message: string): never {
    throw new Violation(`seed ${this.seed} ${this.where}: ${invariant}: ${message}; rerun: ${RERUN(this.seed)}`);
  }
  private get service() { return this.host.service!; }
  private get internals() { return this.service as unknown as Internals; }
  private get stored() { return this.internals.records.get(this.id)!; }
  private get paused() { return this.stored.run.status === "paused"; }
  private action() { return { requestId: randomUUID(), revision: this.stored.run.revision }; }

  async run() {
    this.f.run.members = [];
    this.f.run.headCommit = this.f.run.baseCommit;
    this.f.config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["-e", "0"] }] };
    this.f.writeTeam();
    this.host.open();
    const total = STEPS.reduce((sum, step) => sum + WEIGHTS[step], 0);
    for (let index = 0; index < STEPS_PER_SEED; index++) {
      let roll = this.r.next() * total;
      const step = index === 0 ? "prepare" : STEPS.find(name => (roll -= WEIGHTS[name]) < 0) ?? "pass";
      this.where = `step ${index + 1} (${step})`;
      await this[step]();
      await this.check();
    }
    this.where = "the end";
    await this.finish();
  }

  async close() {
    this.command?.end(new Error("The simulation ended."));
    await this.host.close()?.catch(() => undefined);
  }

  private async check() {
    for (let turn = 0; turn < 3; turn++) {
      await new Promise(resolve => setImmediate(resolve));
      await this.service.idle();
    }
    const pending = this.host.read() as unknown as Stored, id = pending.pending?.id;
    if (this.seen && this.seen !== id && !this.settled.has(this.seen) && this.truth !== "ended")
      this.fail("I9", `the run let go of its stopped preparation while the census says that its processes are ${this.truth}`);
    this.seen = id;
  }

  private async prepare() {
    const { stored, internals } = this;
    if (stored.run.status !== "planning" || stored.pending || stored.halt) return;
    this.truth = "running";
    const recorded = this.r.chance(0.7);
    await internals.enqueue(this.id, () => {
      internals.operation(stored, "member", signal => new Promise((resolve, reject) => {
        this.command = { signal, end: error => { if (error) reject(error); else resolve(); } };
      }), () => {});
      if (!recorded) return;
      delete stored.pending!.recording;
      internals.save(stored);
    });
    bump(this.counts, "prepared");
  }

  private async pause() {
    if (this.stored.run.status !== "planning") return;
    await this.service.pause(this.id, this.action());
    bump(this.counts, this.command ? "paused:preparing" : "paused");
  }

  private async end() {
    const { command } = this;
    if (!command) return;
    this.command = undefined;
    if (!command.signal.aborted || this.r.chance(0.15)) {
      this.truth = "ended";
      command.end();
      return bump(this.counts, "ended:prepared");
    }
    command.end(this.r.pick(FAILURES)());
    bump(this.counts, "ended:stopped");
  }

  private async processes() {
    if (this.command || this.survivor || this.truth === "ended") return;
    this.truth = this.r.pick(this.truth === "running" ? ["unknown", "ended"] : ["running", "ended"]);
  }

  private async advance() { this.clock += this.r.pick([1_000, 31_000, 11 * 60_000]); }

  private async cut(work: (service: TeamService) => Promise<unknown>, label: string) {
    const result = await this.host.call(work, label, this.r.chance(0.3) ? 1 : 0);
    if (!result.stopped) return result;
    bump(this.counts, `cut:${label}`);
    await this.reopen();
    return undefined;
  }

  private async pass() {
    if (!this.paused) return;
    const result = await this.cut(() => this.internals.step(this.stored), "pass");
    if (result?.error !== undefined) throw result.error;
  }

  private async resume() {
    if (!this.paused) return;
    const { revision } = this.stored.run, result = await this.cut(service => service.resume(this.id, this.action()), "resume");
    if (!result) return;
    if (result.error === undefined) {
      if (this.stored.run.status !== "planning" || this.stored.run.revision !== revision + 1 || this.stored.pending)
        this.fail("I10", `the accepted resume left the run ${this.stored.run.status} at revision ${this.stored.run.revision}`);
      return bump(this.counts, "resume:accepted");
    }
    const code = result.error instanceof TeamError ? result.error.code : String(result.error);
    if (!RETRIED.has(code)) this.fail("I10", `the resume of a paused run got ${code}, which ends the goal that sent it`);
    bump(this.counts, `resume:${code}`);
  }

  private async state() {
    const pending = this.stored.pending;
    if (!this.paused || !pending?.failure) return;
    const result = await this.cut(service => service.processesEnded(this.id, { requestId: randomUUID() }), "state");
    if (!result) {
      if (this.truth !== "running") this.settled.add(pending.id);
      return;
    }
    if (result.error !== undefined) return bump(this.counts, "state:refused");
    if (this.truth === "running") this.fail("I9", "the host accepted the owner's statement while the census finds a process");
    this.settled.add(pending.id);
    bump(this.counts, "state:accepted");
  }

  private async restart() {
    if (!this.paused) return;
    const twice = this.r.chance(0.5);
    bump(this.counts, `restart${this.command ? ":preparing" : ""}${twice ? ":twice" : ""}`);
    await this.reopen();
    if (twice) await this.reopen();
  }

  private async reopen() {
    await this.host.restart();
    this.survivor ||= Boolean(this.command) && process.platform === "linux";
    this.command = undefined;
  }

  private async finish() {
    if (this.command) { await this.end(); await this.check(); }
    if (!this.paused) return bump(this.counts, "finish:running");
    const held = Boolean(this.stored.pending);
    if (!this.survivor) this.truth = "ended";
    const quiet = async () => {
      for (let pass = 0; pass < 3; pass++) {
        this.clock += 11 * 60_000;
        await this.internals.step(this.stored);
        await this.check();
      }
    };
    await quiet();
    if (this.survivor) this.fail("I10", "no stop reached the command that outlived the host, so its process holds the run");
    if (this.stored.pending) {
      await this.service.processesEnded(this.id, { requestId: randomUUID() });
      this.settled.add(this.stored.pending?.id ?? "");
      bump(this.counts, "finish:stated");
      await quiet();
    }
    if (this.stored.pending || this.stored.halt) this.fail("I10", `after a clean census the paused run keeps its ${this.stored.pending ? "operation" : "halt"}`);
    await this.service.resume(this.id, this.action()).catch((error: unknown) => this.fail("I10", `after a clean census the resume was refused (${String(error)})`));
    await this.internals.step(this.stored);
    const { run } = this.stored;
    await until(() => run.members.length, Boolean, "the agent that plans again", 20_000);
    const [agent] = run.members;
    if (agent!.role !== "project-manager" || agent!.revision !== run.revision || agent!.baseCommit !== run.headCommit)
      this.fail("I10", `the resumed run prepared a ${agent!.role} of revision ${agent!.revision} at ${agent!.baseCommit}`);
    bump(this.counts, held ? "finish:held" : "finish:free");
  }
}

async function simulatePreparation(seed: number, counts: Counts, variant: PreparationVariant = {}): Promise<void> {
  const f = schedulerFixture(), sim = new PreparationSim(seed, f, counts, variant);
  try { await sim.run(); } finally {
    await sim.close();
    f.close();
  }
}

const CORPUS = 50;
const CONCURRENCY = 8;
const COVERED = ["paused:preparing", "ended:stopped", "ended:prepared", "restart:preparing", "restart:preparing:twice", "cut:pass", "cut:resume", "cut:state", "state:accepted", "state:refused",
  "resume:accepted", "resume:members-stopping", "resume:team-command-running", "finish:held", "finish:free", "finish:stated"];
const MUTATIONS: readonly { name: string; invariant: string; variant: PreparationVariant }[] = [
  { name: "the census finds no process whatever runs", invariant: "I9", variant: { blind: true } },
  { name: "a restart leaves a paused run's interrupted preparation without a failure", invariant: "I10", variant: { patch: service => {
    for (const stored of (service as unknown as Internals).records.values())
      if (stored.run.status === "paused" && stored.pending?.failure?.reason.startsWith("The host restarted")) delete stored.pending.failure;
  } } },
  { name: "a second restart forgets the stop that the first one still owed", invariant: "I10", variant: { patch: service => {
    const host = service as unknown as Internals;
    for (const stored of host.records.values()) if (stored.pending?.failure?.code === "preparation-interrupted") {
      stored.pending.failure.code = "workspace-operation-failed";
      host.save(stored);
    }
  } } },
];

async function sweep(seeds: readonly number[], counts: Counts, variant?: PreparationVariant): Promise<Violation | undefined> {
  for (let at = 0; at < seeds.length; at += CONCURRENCY) {
    const results = await Promise.allSettled(seeds.slice(at, at + CONCURRENCY).map(seed => simulatePreparation(seed, counts, variant)));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure && !(failure.reason instanceof Violation)) throw failure.reason;
    if (failure) return failure.reason;
  }
  return undefined;
}

export function registerPreparationSimulator(register: typeof test): void {
  const only = process.env.TEAM_SIM_SEED;
  const seeds = only === undefined ? Array.from({ length: CORPUS }, (_, index) => 1 + index) : [Number(only)];
  register("a run paused while an agent is prepared waits for its processes and then plans again (INF-795)", { timeout: 300_000 }, async context => {
    const counts: Counts = {}, started = performance.now();
    const violation = await sweep(seeds, counts);
    if (violation) throw violation;
    context.diagnostic(`preparation sim: ${seeds.length} seeds in ${((performance.now() - started) / 1000).toFixed(1)} s, ${JSON.stringify(counts)}`);
    if (only === undefined) for (const name of COVERED) assert.ok((counts[name] ?? 0) > 0, `the corpus must reach ${name}`);
  });
  for (const { name, invariant, variant } of MUTATIONS)
    register(`the preparation simulator catches a mutant: ${name} (${invariant})`, { skip: only !== undefined, timeout: 300_000 }, async context => {
      const violation = await sweep(seeds, {}, variant);
      assert.ok(violation, `none of ${seeds.length} seeds caught it`);
      assert.match(violation.message, new RegExp(`: ${invariant}: `), `caught by another invariant first: ${violation.message}`);
      context.diagnostic(`caught at ${violation.message.split("; rerun")[0]}`);
    });
}
