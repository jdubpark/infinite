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
  private readonly standing = this.seed % 2 === 0;
  private readonly texts: string[] = [];
  private halt?: string;
  private paused = false;

  protected create() { return this.standing ? standing(CADENCE) : finite({ maxRuns: RUNS, maxMinutes: 60 }); }

  protected async events() {
    const { teams } = this.w, run = this.goal.activeTeamId, status = run === undefined ? undefined : teams.get(run).status, roll = this.r.next();
    if (this.paused) {
      if (status === "delivering" && roll < 0.3) teams.settle(run!, "ready-for-review", {}, 1);
      else if (roll < 0.8) await this.release(status === "paused" && teams.hasDeliveryAttempt(run!));
    } else if (this.goal.status !== "running") return;
    else if (roll < 0.35) await this.stop(status);
    else if (run === undefined) this.w.advance(CADENCE);
    else if (roll < 0.75 && !teams.hasDeliveryAttempt(run)) teams.deliver(run);
    else if (roll < 0.9) teams.settle(run, "ready-for-review", {}, 1);
  }

  private async stop(status: string | undefined) {
    this.halt = this.r.chance(0.5) ? randomUUID() : undefined;
    if (this.halt) await this.owner.haltPause({ haltId: this.halt, reason: "Halted by the owner." }, (_projects, id) => id === this.id);
    else await this.owner.pause(this.id, this.act());
    this.paused = true;
    bump(this.counts, `${this.halt ? "halt" : "pause"}:${status ?? "between-cycles"}`);
  }

  private async release(held: boolean) {
    const text = `Continue ${this.texts.length + 1}.`;
    if (this.halt) {
      await this.owner.haltResume(this.halt, () => undefined, false);
      this.halt = undefined;
      this.paused = held;
      bump(this.counts, held ? "release:held" : "release:resumed");
    } else if (!held) {
      await this.resumed({});
      bump(this.counts, "resume:plain");
    } else if (this.r.chance(0.4)) {
      await this.owner.resume(this.id, this.act()).catch((error: unknown) => { if (!(error instanceof TeamError)) throw error; });
      bump(this.counts, "resume:refused");
    } else {
      this.texts.push(text);
      if (this.r.chance(0.4)) {
        await this.stoppedBeforeSave(() => this.owner.resume(this.id, this.act({ text })));
        bump(this.counts, "resume:host-stopped-before-save");
      } else {
        await this.resumed({ text });
        bump(this.counts, "resume:confirmed");
      }
    }
  }

  private async resumed(extra: { text?: string }) {
    await this.owner.resume(this.id, this.act(extra)).catch((error: unknown) => this.fail("I26", "a resume", String(error)));
    this.paused = false;
  }

  protected invariants(goal: ProductGoal, where: string) {
    const agents = this.w.teams.deliveryAgents.filter(item => goal.cycles.some(cycle => cycle.teamId === item.run)).map(item => item.text);
    if (agents.join() !== this.texts.join()) this.fail("I27", where, `the delivery agents after a stop carry "${agents.join()}", and the owner sent "${this.texts.join()}"`);
    const ended = !this.standing && goal.cycles.length === RUNS && goal.activeTeamId === undefined, expected = this.paused ? "paused" : ended ? "ready-for-review" : "running";
    if (goal.status !== expected) this.fail("I26", where, `the goal is ${goal.status} and shows ${JSON.stringify(goal.reason)}; expected ${expected}`);
  }

  protected tick() {}

  protected outside() {}

  protected reference() {}
}

export const simulateDelivery = (t: TestContext, seeds: readonly number[], counts: Counts, options: Options = {}) => simulateKind(t, DeliverySim, seeds, counts, options);
export const simulateStoppedDelivery = (t: TestContext, seeds: readonly number[], counts: Counts, options: Options = {}) => simulateKind(t, StoppedDeliverySim, seeds, counts, options);
