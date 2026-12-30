import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { CheckObservation } from "../../packages/host/src/check-observations.js";
import type { BestGap } from "../../packages/host/src/goal-metrics.js";
import { GoalService } from "../../packages/host/src/goals.js";
import type { GoalCycle, ProductGoal } from "../../packages/host/src/goal-types.js";
import type { Criterion, ObjectiveRecord } from "../../packages/host/src/objective-types.js";
import { pinDigest, pinPlans, pinResultOf, type PinOutcome, type PinResult } from "../../packages/host/src/pin-result.js";
import type { TeamView } from "../../packages/host/src/team-types.js";
import type { TeamService } from "../../packages/host/src/teams.js";
import { promotedSeal } from "../objective-v2-fixture.js";
import { bump, type Counts, type Rand, rand } from "../outcome-sim-script.js";
import { RERUN, Violation } from "./goal-metrics-sim.js";
import { assessmentOf, finite, standing, stubFixture } from "./verdict-goals.js";

type Held = { goal: ProductGoal; objectiveRecord?: unknown; bestGaps?: BestGap[] };
type Next = "continue" | "wait" | "block";
export type Internals = {
  records: Map<string, Held>;
  step(stored: Held): Promise<void>;
  save(stored: Held): void;
  afterFailure(stored: Held, team: TeamView | undefined): Next;
  settleCycle(stored: Held, cycle: GoalCycle, team?: TeamView): void;
};
export type Mutation = (service: Internals) => void;
type Options = { mutate?: Mutation; reference?: false };
type Pins = PinResult | "pending" | undefined;

class Crash extends Error {}

const LIMIT = 3, ROUNDS = 20, SIZE = 2, CADENCE = 30;
const HEAD = "b".repeat(40), OTHER = "c".repeat(40), BLOBS = ["1".repeat(40), "2".repeat(40)];
const COMMANDS = ["d".repeat(64), "e".repeat(64)], NAMES = ["p95.ms", "size.kb"], PATH = "scripts/bench.mjs";
const fields = (value: object) => value as Partial<TeamView>;
const OPEN: Readonly<Record<string, Partial<TeamView>>> = {
  "pending-operation": fields({ pendingOperation: { id: randomUUID(), kind: "check", revision: 1, failed: false } }),
  "leftover-process": fields({ leftoverProcesses: { since: "2026-11-14T00:00:00.000Z" } }),
  "delivery-attempt": {},
  "delivery-recovery": fields({ deliveryRecovery: { status: "complete" } }),
  "delivery-receipt": fields({ deliveryReceipt: { revision: 1 } }),
  "unpublished-head": fields({ headCommit: HEAD, publication: { failure: { commit: HEAD } } }),
  "issue-changed": fields({ linear: { status: "blocked" } }),
};
const DRAINS: Readonly<Record<string, Partial<TeamView>>> = {
  "member-running": fields({ members: ["running", "stopped"].map(status => ({ memberId: randomUUID(), role: "implementer", revision: 1, status })) }),
  "publishing": { publishing: true },
  "issue-pending": fields({ linear: { status: "pending" } }),
};
const SETTLED: Partial<TeamView> = fields({ publishing: undefined, linear: undefined });

function world(t: TestContext) {
  const f = stubFixture(t);
  f.config.projects.push({ ...structuredClone(f.config.projects[0]!), id: "supervised", autonomy: "supervised" });
  const attempts = new Set<string>(), observations = new Map<string, CheckObservation[]>(), pins = new Map<string, Pins>();
  Object.assign(f.teams, {
    hasDeliveryAttempt: (id: string) => attempts.has(id),
    reviewedObservations: (id: string) => structuredClone(observations.get(id)),
    objectiveTests: { reviewedPins: (id: string) => structuredClone(pins.get(id)) },
  });
  return { ...f, attempts, observations, pins };
}
type World = ReturnType<typeof world>;

abstract class Sim {
  protected readonly r: Rand;
  protected id = "";
  private service!: GoalService;
  private disk = "";
  private savesLeft = Infinity;

  constructor(protected readonly seed: number, protected readonly counts: Counts, protected readonly w: World, private readonly options: Options) {
    this.r = rand(seed * 2654435761);
  }

  protected abstract create(): ReturnType<typeof finite>;
  protected abstract events(): Promise<void>;
  protected abstract tick(): void;
  protected abstract invariants(goal: ProductGoal, where: string): void;
  protected abstract reference(goal: ProductGoal, where: string): void;

  protected get internals() { return this.service as unknown as Internals; }
  protected get held() { return this.internals.records.get(this.id)!; }
  protected get goal() { return this.held.goal; }
  protected get launched() { return this.w.teams.launches.filter(item => item.context.id === this.id).map(item => item.request.requestId); }
  protected act<T extends object>(extra: T = {} as T) { return { requestId: randomUUID(), revision: this.goal.revision, ...extra }; }
  protected get owner() { return this.service; }

  protected fail(invariant: string, where: string, message: string): never {
    throw new Violation(`seed ${this.seed}: ${invariant}: ${where}: ${message}; rerun with ${RERUN(this.seed)}`);
  }

  private open() {
    this.service = new GoalService(this.w.config, Buffer.alloc(32), this.w.teams as unknown as TeamService);
    this.internals.save = stored => {
      if (--this.savesLeft < 0) throw new Crash("The host stopped before a save.");
      this.disk = JSON.stringify(stored);
    };
    if (this.disk) this.internals.records.set(this.id, JSON.parse(this.disk) as Held);
    this.options.mutate?.(this.internals);
  }

  protected async step(where: string) {
    for (;;) {
      this.savesLeft = this.r.chance(0.25) ? this.r.int(0, 5) : Infinity;
      try { await this.internals.step(this.held); break; }
      catch (error) {
        if (!(error instanceof Crash)) throw error;
        bump(this.counts, "host:crashed-in-step");
        this.savesLeft = Infinity;
        this.open();
      }
    }
    this.savesLeft = Infinity;
    if (this.r.chance(0.2)) { this.open(); bump(this.counts, "host:restarted"); }
    this.tick();
    this.invariants(this.goal, where);
    if (this.options.reference !== false) this.reference(this.goal, where);
  }

  async run() {
    this.open();
    this.id = (await this.service.create(this.create())).id;
    await this.step("start");
    for (let round = 1; round <= ROUNDS; round++) {
      await this.events();
      await this.step(`round ${round}`);
    }
  }
}

type Run = { id: string; end?: "failed" | "reviewed" | "limited" | "stopped"; open?: string; drain?: string; lost?: true };

class FiniteSim extends Sim {
  private readonly supervised = this.r.chance(0.08);
  private readonly maxRuns = this.r.int(1, 7);
  private readonly maxMembers = this.r.pick([4, 8, 24, 24]);
  private readonly runs: Run[] = [];
  private status = "running";
  private counted = false;
  private row = 0;
  private members = 0;
  private expected = 0;

  protected create() { return finite({ projectId: this.supervised ? "supervised" : "fixture", maxRuns: this.maxRuns, maxMembers: this.maxMembers, maxMinutes: 60 }); }

  protected async events() {
    const run = this.runs.at(-1)!, goal = this.goal;
    if (run.drain && this.r.chance(0.5)) this.drained(run);
    else if (run.end === "failed" && !goal.activeTeamId && goal.status === "paused" && this.r.chance(0.4)) this.obstruct(run, "after its goal paused");
    if (goal.status === "paused") {
      if (this.r.chance(0.6)) { await this.owner.resume(this.id, this.act()); this.status = "running"; bump(this.counts, `owner:resumed-${run.end ?? "working"}`); }
    } else if (goal.status === "limit-reached") {
      if (goal.stopReason === "deadline" && !goal.activeTeamId && this.r.chance(0.7)) {
        await this.owner.extend(this.id, this.act({ minutes: 60 }));
        this.status = "running";
        bump(this.counts, `owner:extended-${run.end}`);
      }
    } else if (goal.status === "running") {
      const roll = this.r.next();
      if (roll < 0.14) { await this.owner.pause(this.id, this.act()); this.status = "paused"; bump(this.counts, `owner:paused-${run.end ?? "working"}`); }
      else if (roll < 0.19) { this.w.advance(Math.max(0, Date.parse(goal.deadlineAt) - Date.now()) / 60_000); bump(this.counts, `time:up-${run.end ?? "working"}`); }
      else if (!run.end && roll < 0.95) this.finish(run);
    }
  }

  private finish(run: Run) {
    const roll = this.r.next();
    run.end = roll < 0.75 ? "failed" : roll < 0.96 ? "reviewed" : "limited";
    this.members += SIZE;
    this.show(run, run.end === "limited" ? { blockCode: "provider-limit" } : {});
    if (run.end !== "failed") return;
    const next = this.r.next();
    if (next < 0.12) this.obstruct(run, "at its end");
    else if (next < 0.6) {
      run.drain = this.r.pick(Object.keys(DRAINS));
      this.show(run, DRAINS[run.drain]!);
      bump(this.counts, `drain:${run.drain}`);
    }
  }

  private show(run: Run, extra: Partial<TeamView>) {
    this.w.teams.settle(run.id, run.end === "reviewed" ? "ready-for-review" : "blocked", { ...SETTLED, ...extra }, SIZE);
  }

  private drained(run: Run) {
    run.drain = undefined;
    this.show(run, {});
    if (this.r.chance(0.35)) this.obstruct(run, "after it drained");
  }

  private obstruct(run: Run, when: string) {
    if (when !== "at its end" && this.r.chance(0.2)) {
      run.lost = true;
      this.w.teams.forget(run.id);
      bump(this.counts, `lost:${when}`);
      return;
    }
    run.open = this.r.pick(Object.keys(OPEN));
    if (run.open === "delivery-attempt") this.w.attempts.add(run.id);
    this.show(run, OPEN[run.open]!);
    bump(this.counts, `open:${run.open}`);
    bump(this.counts, `open:${when}`);
  }

  private mayContinue(run: Run) {
    return !this.supervised && !run.lost && !run.open && this.row < LIMIT && this.expected < this.maxRuns && this.members < this.maxMembers && Date.now() < Date.parse(this.goal.deadlineAt);
  }

  protected tick() {
    const run = this.runs.at(-1);
    if (["running", "paused"].includes(this.status) && Date.now() >= Date.parse(this.goal.deadlineAt)) {
      this.status = "limit-reached";
      if (run && !run.end) { run.end = "stopped"; this.row = 0; }
    }
    if (this.status === "running" && run) {
      if (!run.end) return;
      if (!this.counted && run.end === "failed") {
        this.row++;
        this.counted = this.mayContinue(run);
        bump(this.counts, this.counted ? "finite:counted" : this.row >= LIMIT ? "finite:third-failure" : "finite:ended");
        if (!this.counted) this.status = "blocked";
      } else if (this.counted && !this.mayContinue(run)) { this.status = "blocked"; bump(this.counts, "finite:ended-after-counting"); }
      else if (run.end === "limited") this.status = "blocked";
      if (run.end === "reviewed") this.row = 0;
      if (this.status === "running" && !run.drain) {
        if (this.members >= this.maxMembers) this.status = "limit-reached";
        else if (this.expected >= this.maxRuns) this.status = "ready-for-review";
      }
      if (this.status !== "running" || run.drain) return;
      if (this.counted) bump(this.counts, "finite:continued");
    } else if (run) return;
    this.expected++;
    this.counted = false;
  }

  protected invariants(goal: ProductGoal, where: string) {
    const started = this.launched, previous = this.runs.at(-1);
    if (started.length > this.runs.length) {
      if (started.length > this.runs.length + 1) this.fail("I6", where, "one step started two runs");
      if (previous?.end === "failed" && (previous.open || previous.drain || previous.lost))
        this.fail("I7", where, `a run started after a failed run with ${previous.open ?? previous.drain ?? "a lost record"}`);
      if (started.length > this.maxRuns) this.fail("I8", where, `${started.length} runs of at most ${this.maxRuns}`);
      if (this.runs.length >= LIMIT && this.runs.slice(-LIMIT).every(run => run.end === "failed")) this.fail("I9", where, `a run started after ${LIMIT} failed runs in a row`);
      this.runs.push({ id: started.at(-1)! });
    }
    if (goal.maxRuns !== undefined && goal.cycles.length > this.maxRuns) this.fail("I8", where, `${goal.cycles.length} cycles of at most ${this.maxRuns}`);
  }

  protected reference(goal: ProductGoal, where: string) {
    const seen = `the goal is ${goal.status} after ${this.runs.length} runs and its last cycle is ${goal.cycles.at(-1)?.class ?? "not counted"}; the reference is ${this.status} after ${this.expected} and ${this.counted ? "counts" : "does not count"} its last run`;
    if (goal.status !== this.status || this.runs.length !== this.expected || this.counted && goal.cycles.at(-1)?.class !== "failed") this.fail("I6", where, seen);
  }
}

type Metric = { id: string; command: string; name: string; limit: number; up: boolean; blob: string };
type Best = { key: string; gap: number };

class StandingSim extends Sim {
  private metrics: Metric[] = [];
  private base!: ObjectiveRecord;
  private readonly best = new Map<string, Best>();
  private round = 0;
  private status = "running";
  private row = 0;
  private distance = 9;

  protected create() { return standing(CADENCE); }

  private keyOf(metric: Metric) { return JSON.stringify(metric); }

  private metric(id: string): Metric {
    return { id, command: this.r.pick(COMMANDS), name: this.r.pick(NAMES), limit: this.r.int(40, 41), up: this.r.chance(0.5), blob: this.r.chance(0.8) ? BLOBS[0]! : BLOBS[1]! };
  }

  private criterion(metric: Metric): Criterion {
    return { id: metric.id, origin: "owner", statement: `Metric ${metric.id} stays in its bound`, check: { kind: "metric", command: metric.command, name: metric.name }, producer: "host",
      threshold: { kind: "bound", ...(metric.up ? { atLeast: metric.limit } : { atMost: metric.limit }) }, pinned: [{ path: PATH, blob: metric.blob, mode: "100644" }], state: "active" };
  }

  private redefine() {
    this.base ??= structuredClone(this.held.objectiveRecord) as ObjectiveRecord;
    this.metrics = ["m1", "m2"].slice(0, this.r.pick([0, 1, 1, 2, 2, 2])).map(id => {
      const kept = this.metrics.find(item => item.id === id);
      return kept && this.r.chance(0.5) ? kept : this.metric(id);
    });
    const stored = this.held;
    stored.objectiveRecord = this.metrics.length ? promotedSeal(this.base, { criteria: [...this.base.criteria, ...this.metrics.map(item => this.criterion(item))] }) : structuredClone(this.base);
    this.internals.save(stored);
  }

  protected async events() {
    this.round++;
    if (this.round === 1 || this.r.chance(0.12)) { this.redefine(); bump(this.counts, "metric:redefined"); }
    if (this.goal.status === "paused") {
      if (this.r.chance(0.3)) return;
      await this.owner.resume(this.id, this.act());
      this.status = "running";
      this.row = 0;
      bump(this.counts, "owner:resumed-standing");
    }
    const run = this.launched.at(-1)!;
    if (this.w.teams.get(run).status !== "planning") { this.w.advance(CADENCE); return; }
    const roll = this.r.next();
    if (roll < 0.1) { this.w.teams.settle(run, "blocked", {}, 1); this.count(false); }
    else if (roll < 0.14) { this.w.teams.settle(run, "no-change", {}, 1); this.count(true); }
    else {
      const met = this.r.chance(0.06), closer = this.measure(run);
      this.w.teams.settle(run, "ready-for-review", { headCommit: HEAD, assessment: met ? assessmentOf(2, 0) : assessmentOf(0, 2) }, 1);
      this.count(met || closer);
    }
  }

  private count(progress: boolean) {
    this.row = progress ? 0 : this.row + 1;
    if (this.row >= LIMIT) { this.status = "paused"; bump(this.counts, "standing:paused"); }
  }

  private measure(run: string): boolean {
    this.distance = Math.max(-1, this.distance + this.r.pick([-1, -1, 0, 0, 1]));
    const values = new Map<string, { value?: number; head: string }>();
    for (const command of COMMANDS) for (const name of NAMES) {
      const roll = this.r.next(), up = this.metrics.some(item => item.command === command && item.name === name && item.up);
      if (roll < 0.1) continue;
      values.set(`${command} ${name}`, { head: roll < 0.15 ? OTHER : HEAD, ...(roll < 0.2 ? {} : { value: up ? 40 - this.distance : 41 + this.distance }) });
    }
    this.w.observations.set(run, [...values].map(([key, item]) => ({ command: key.split(" ")[0]!, name: key.split(" ")[1]!, revision: 1, round: 0, head: item.head, at: new Date().toISOString(),
      state: item.value === undefined ? "invalid" : "value", ...(item.value === undefined ? {} : { value: item.value }) })));
    const proven = this.prove(run);
    let closer = false;
    for (const id of this.best.keys()) if (!this.metrics.some(item => item.id === id && this.keyOf(item) === this.best.get(id)!.key)) { this.best.delete(id); bump(this.counts, "gap:dropped"); }
    for (const metric of this.metrics) {
      const found = values.get(`${metric.command} ${metric.name}`), best = this.best.get(metric.id);
      if (found?.value === undefined || found.head !== HEAD) { bump(this.counts, "gap:unmeasured"); continue; }
      if (!proven.has(metric.id)) { bump(this.counts, "gap:unproven"); continue; }
      const gap = Math.max(0, metric.up ? metric.limit - found.value : found.value - metric.limit);
      bump(this.counts, best === undefined ? "gap:first" : gap < best.gap ? "gap:closer" : gap === best.gap ? "gap:tie" : "gap:farther");
      if (best && gap < best.gap) closer = true;
      this.best.set(metric.id, { key: this.keyOf(metric), gap: Math.min(gap, best?.gap ?? gap) });
    }
    return closer;
  }

  private prove(run: string): Set<string> {
    const roll = this.r.next();
    if (roll < 0.08) { this.w.pins.set(run, roll < 0.04 ? "pending" : undefined); return new Set(); }
    const criteria = this.metrics.map(item => this.criterion(item)), proven = new Set<string>(), live = new Map<string, string>();
    const blob = this.r.chance(0.85) ? this.metrics[0]?.blob ?? BLOBS[0]! : this.r.pick(BLOBS), outcome: PinOutcome = this.r.chance(0.05) ? { state: "missing" } : { state: "regular", blob, mode: "100644" };
    for (const [index, metric] of this.metrics.entries()) {
      const verified = this.r.chance(0.95);
      live.set(metric.id, verified ? pinDigest(criteria[index]!.pinned!) : "stale");
      if (verified && outcome.state === "regular" && blob === metric.blob && roll >= 0.12) proven.add(metric.id);
    }
    this.w.pins.set(run, pinResultOf(roll < 0.12 ? OTHER : HEAD, pinPlans(criteria), new Map([[PATH, outcome]]), live));
    return proven;
  }

  protected tick() {}

  protected invariants(goal: ProductGoal, where: string) {
    if (this.row >= LIMIT && goal.status === "running") this.fail("I10", where, `the goal still runs after ${this.row} cycles without a met criterion or a closer number`);
  }

  protected reference(goal: ProductGoal, where: string) {
    const gaps = (rows: Iterable<readonly [string, number]>) => JSON.stringify([...rows].sort());
    const kept = gaps((this.held.bestGaps ?? []).map(row => [row.criterion, row.gap] as const)), expected = gaps([...this.best].map(([id, best]) => [id, best.gap] as const));
    if (kept !== expected) this.fail("I11", where, `the goal keeps the gaps ${kept}; the reference keeps ${expected}`);
    if (goal.status !== this.status || (goal.failedCycles ?? 0) !== this.row) this.fail("I6", where, `the goal is ${goal.status} with ${goal.failedCycles ?? 0} failures; the reference is ${this.status} with ${this.row}`);
  }
}

export async function simulateSurvival(t: TestContext, kind: "finite" | "standing", seeds: readonly number[], counts: Counts, options: Options = {}): Promise<Violation | undefined> {
  const w = world(t), Kind = kind === "finite" ? FiniteSim : StandingSim;
  for (const seed of seeds) {
    try { await new Kind(seed, counts, w, options).run(); }
    catch (error) {
      if (error instanceof Violation) return error;
      throw error;
    }
  }
  return undefined;
}
