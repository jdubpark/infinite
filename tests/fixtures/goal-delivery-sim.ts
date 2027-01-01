import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { ProductGoal } from "../../packages/host/src/goal-types.js";
import { TeamError } from "../../packages/host/src/teams.js";
import { bump, type Counts } from "../outcome-sim-script.js";
import { type Options, Sim, simulateKind } from "./goal-survival-sim.js";
import { finite, standing } from "./verdict-goals.js";

const CADENCE = 30, RUNS = 5;
export const LATE_DIRECTION = /had already started its delivery, so it did not receive the direction\./;

class DeliverySim extends Sim {
  private readonly standing = this.seed % 2 === 0;
  private readonly directions: string[] = [];
  private readonly received: string[] = [];
  private late = 0;
  private started = 0;

  protected create() { return this.standing ? standing(CADENCE) : finite({ maxRuns: RUNS, maxMinutes: 60 }); }

  protected async events() {
    if (this.goal.status !== "running") return;
    const run = this.goal.activeTeamId, roll = this.r.next();
    if (roll < 0.4) await this.direct(run);
    else if (run === undefined) this.w.advance(CADENCE);
    else if (roll < 0.7 && !this.w.teams.hasDeliveryAttempt(run)) this.w.teams.deliver(run);
    else if (roll < 0.9) this.w.teams.settle(run, "ready-for-review", {}, 1);
  }

  private async direct(run: string | undefined) {
    const text = `Direction ${this.directions.length + 1}.`;
    if (run !== undefined && this.w.teams.hasDeliveryAttempt(run)) {
      const before = structuredClone(this.held);
      const said = await this.owner.steer(this.id, this.act({ text })).then(() => "accepted", (error: unknown) => error instanceof TeamError ? error.code : String(error));
      if (said !== "delivery-reconciliation-required") this.fail("I24", "a direction during a delivery", `the goal answered ${said}`);
      if (!isDeepStrictEqual(this.held, before)) this.fail("I24", "a direction during a delivery", "the refused direction changed the goal");
      bump(this.counts, "direction:refused");
      return;
    }
    await this.owner.steer(this.id, this.act({ text }));
    this.directions.push(text);
    if (run === undefined) bump(this.counts, "direction:between-cycles");
    else if (this.r.chance(0.5)) {
      this.received.push(text);
      bump(this.counts, "direction:in-time");
    } else {
      this.w.teams.deliver(run);
      this.late++;
      bump(this.counts, `direction:too-late-${this.standing ? "standing" : "finite"}`);
    }
  }

  protected invariants(goal: ProductGoal, where: string) {
    const ended = !this.standing && goal.cycles.length === RUNS && goal.activeTeamId === undefined;
    if (goal.status !== (ended ? "ready-for-review" : "running")) this.fail("I22", where, `the goal is ${goal.status} and shows ${JSON.stringify(goal.reason)} while its work goes on`);
    const { launches, steers } = this.w.teams, runs = launches.filter(item => item.context.id === this.id);
    const received = steers.filter(item => runs.some(run => run.request.requestId === item.run)).map(item => item.text);
    if (!isDeepStrictEqual(received, this.received)) this.fail("I25", where, `the runs received ${JSON.stringify(received)} of ${JSON.stringify(this.received)}`);
    const named = goal.events.filter(event => LATE_DIRECTION.test(event.text)).length;
    if (named !== this.late) this.fail("I23", where, `the history names ${named} of ${this.late} directions that came too late`);
    for (const { request } of runs.slice(this.started)) {
      const missing = this.directions.find(text => !request.objective.includes(text));
      if (missing) this.fail("I23", where, `a later run does not read "${missing}"`);
      if (this.late) bump(this.counts, "run:reads-a-late-direction");
    }
    this.started = runs.length;
  }

  protected tick() {}

  protected outside() {}

  protected reference() {}
}

class StoppedDeliverySim extends Sim {
  protected readonly standing = this.seed % 2 === 0;
  private readonly asked = new Map<string, string>();
  private readonly confirmed = new Set<string>();
  private readonly early: string[] = [];
  private readonly texts: string[] = [];
  protected halt?: string;
  protected paused = false;
  protected blocked = false;

  protected create() {
    this.w.teams.onDeliveryAgent = text => {
      const request = this.asked.get(text);
      if (request !== undefined && !this.saved.receipts[request]) this.early.push(text);
    };
    return this.standing ? standing(CADENCE) : finite({ maxRuns: RUNS, maxMinutes: 60 });
  }

  private get agents() { return this.w.teams.deliveryAgents.filter(item => this.goal.cycles.some(cycle => cycle.teamId === item.run)).map(item => item.text); }

  protected async events() {
    const { teams } = this.w, run = this.goal.activeTeamId, status = run === undefined ? undefined : teams.get(run).status, roll = this.r.next();
    if (this.paused) {
      if (roll < 0.8) await this.release(status === "paused" && teams.hasDeliveryAttempt(run!));
    } else if (this.goal.status !== "running") return;
    else if (roll < 0.35) await this.stop(status);
    else if (run === undefined) this.w.advance(CADENCE);
    else if (roll < 0.75 && !teams.hasDeliveryAttempt(run)) teams.deliver(run);
    else if (roll < 0.9) teams.settle(run, "ready-for-review", {}, 1);
  }

  protected async stop(status: string | undefined) {
    this.halt = this.r.chance(0.5) ? randomUUID() : undefined;
    if (this.halt) await this.owner.haltPause({ haltId: this.halt, reason: "Halted by the owner." }, (_projects, id) => id === this.id);
    else await this.owner.pause(this.id, this.act());
    this.paused = true;
    bump(this.counts, `${this.halt ? "halt" : "pause"}:${status ?? "between-cycles"}`);
  }

  private async release(held: boolean) {
    if (this.halt) {
      await this.owner.haltResume(this.halt, () => undefined, false);
      this.halt = undefined;
      this.paused = held;
      bump(this.counts, held ? "release:held" : "release:resumed");
    } else if (!held) {
      await this.resumed(this.act());
      bump(this.counts, "resume:plain");
    } else if (this.r.chance(0.3)) {
      await this.owner.resume(this.id, this.act()).catch((error: unknown) => { if (!(error instanceof TeamError)) throw error; });
      bump(this.counts, "resume:refused");
    } else await this.confirm(this.goal.activeTeamId!);
  }

  private async confirm(run: string) {
    const text = `Continue ${this.asked.size + 1}.`, body = this.act({ text });
    this.asked.set(text, body.requestId);
    if (this.r.chance(0.4)) {
      const before = structuredClone(this.held), hostStops = this.r.chance(0.5);
      await this.unsaved(() => this.owner.resume(this.id, body), hostStops);
      bump(this.counts, hostStops ? "confirm:host-stopped-before-save" : "confirm:save-failed");
      if (!hostStops && !isDeepStrictEqual(this.held, before)) this.fail("I29", "a confirmation", "the goal changed and was not saved");
      if (this.r.chance(0.5)) return;
      bump(this.counts, "confirm:sent-again");
    }
    await this.resumed(body);
    this.confirmed.add(body.requestId);
    bump(this.counts, "resume:confirmed");
    const next = this.r.next();
    if (next < 0.3) await this.stop("confirmed");
    else if (next < 0.45) {
      this.w.teams.refusing.add(run);
      this.paused = true;
      bump(this.counts, "confirm:run-refused");
    } else {
      this.texts.push(text);
      if (next > 0.6 || !await this.tickWithFailedSave()) return;
      this.blocked = this.agents.includes(text);
      this.paused = !this.blocked;
      if (this.paused) this.texts.pop();
      bump(this.counts, `confirm:step-failed-${this.paused ? "before" : "after"}-the-run-had-it`);
    }
  }

  private async resumed(body: { requestId: string; revision: number; text?: string }) {
    await this.owner.resume(this.id, body).catch((error: unknown) => this.fail("I26", "a resume", String(error)));
    this.paused = false;
  }

  protected invariants(goal: ProductGoal, where: string) {
    const { receipts } = this.saved, lost = [...this.confirmed].filter(request => !receipts[request]), run = goal.activeTeamId;
    if (this.early.length || lost.length) this.fail("I29", where, `an agent started for "${this.early.join()}" before the goal was saved, and ${lost.length} accepted confirmations are not on disk`);
    if (goal.status === "paused" && run !== undefined && this.w.teams.get(run).status === "delivering") this.fail("I28", where, "a delivery agent works while the goal is paused");
    if (this.agents.join() !== this.texts.join()) this.fail("I27", where, `the delivery agents after a stop carry "${this.agents.join()}", and the runs had to receive "${this.texts.join()}"`);
    const expected = this.expected(goal);
    if (goal.status !== expected) this.fail("I26", where, `the goal is ${goal.status} and shows ${JSON.stringify(goal.reason)}; expected ${expected}`);
  }

  protected expected(goal: ProductGoal) {
    const ended = !this.standing && goal.cycles.length === RUNS && goal.activeTeamId === undefined;
    return this.blocked ? "blocked" : this.paused ? "paused" : ended ? "ready-for-review" : "running";
  }

  protected tick() { this.w.teams.refusing.clear(); }

  protected outside() {}

  protected reference() {}
}

class LimitedDeliverySim extends StoppedDeliverySim {
  private limited?: string;
  private over = false;
  private cancelled?: string;

  protected async events() {
    const run = this.goal.activeTeamId;
    if (this.cancelled !== undefined) return;
    if (this.over) return this.extend("ended");
    if (this.limited !== undefined) return this.atLimit(this.limited);
    if (this.blocked || run === undefined || !this.w.teams.hasDeliveryAttempt(run) || !this.r.chance(0.4)) return super.events();
    this.w.advance(Math.max(0, Date.parse(this.goal.deadlineAt) - Date.now()) / 60_000);
    this.limited = run;
    bump(this.counts, `limit:${this.paused ? "paused" : "running"}`);
  }

  private async atLimit(run: string) {
    const { teams } = this.w, working = teams.get(run).status === "delivering", roll = this.r.next();
    if (roll < 0.1) {
      await this.owner.cancel(this.id, this.act());
      this.cancelled = run;
      this.limited = undefined;
      bump(this.counts, `limit:cancelled-while-${working ? "working" : "paused"}`);
    } else if (!working) {
      if (roll < 0.35) await this.refused();
      else if (this.halt && roll < 0.6) {
        await this.owner.haltResume(this.halt, () => undefined, false);
        this.halt = undefined;
        bump(this.counts, "limit:halt-released");
      } else if (roll < 0.85) await this.extend("paused");
    } else if (roll < 0.25) bump(this.counts, "limit:not-seen-by-the-run");
    else if (roll < 0.35) await this.stop("at-the-limit");
    else if (roll < 0.55) {
      teams.settle(run, "ready-for-review", {}, 1);
      this.limited = undefined;
      this.over = !this.standing;
      bump(this.counts, "limit:report-recorded");
    } else {
      teams.settle(run, "paused");
      this.paused = true;
      bump(this.counts, "limit:run-paused");
    }
  }

  private async refused() {
    const before = structuredClone(this.held), body = this.act(this.r.chance(0.5) ? { text: "Nobody extended the limit." } : {});
    const said = await this.owner.resume(this.id, body).then(() => "accepted", (error: unknown) => error instanceof TeamError ? error.code : String(error));
    if (said !== "goal-deadline" || !isDeepStrictEqual(this.held, before)) this.fail("I30", "a resume after the limit", `the goal answered ${said}${isDeepStrictEqual(this.held, before) ? "" : " and changed"}`);
    bump(this.counts, "limit:resume-refused");
  }

  private async extend(when: string) {
    await this.owner.extend(this.id, this.act({ minutes: 60 })).catch((error: unknown) => this.fail("I30", "an extension", String(error)));
    this.limited = undefined;
    this.over = false;
    bump(this.counts, `extend:${when}`);
  }

  protected expected(goal: ProductGoal) { return this.over ? "limit-reached" : super.expected(goal); }

  protected invariants(goal: ProductGoal, where: string) {
    const last = this.launched.at(-1), run = this.limited ?? this.cancelled;
    if (this.limited !== undefined && (!["running", "paused"].includes(goal.status) || goal.activeTeamId !== run || goal.stopReason !== undefined || last !== run))
      this.fail("I30", where, `the limit passed during a delivery, and the goal is ${goal.status} with ${goal.activeTeamId === run ? "that run" : goal.activeTeamId === undefined ? "no run" : "another run"}`);
    if (this.cancelled === undefined) return super.invariants(goal, where);
    if (goal.status !== "cancelled" || this.w.teams.get(this.cancelled).status !== "cancelled" || last !== run)
      this.fail("I31", where, `the owner cancelled the goal at its limit, and it is ${goal.status} with a run that is ${this.w.teams.get(this.cancelled).status}`);
  }
}

export const simulateDelivery = (t: TestContext, seeds: readonly number[], counts: Counts, options: Options = {}) => simulateKind(t, DeliverySim, seeds, counts, options);
export const simulateStoppedDelivery = (t: TestContext, seeds: readonly number[], counts: Counts, options: Options = {}) => simulateKind(t, StoppedDeliverySim, seeds, counts, options);
export const simulateLimitedDelivery = (t: TestContext, seeds: readonly number[], counts: Counts, options: Options = {}) => simulateKind(t, LimitedDeliverySim, seeds, counts, options);
