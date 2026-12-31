import type { TestContext } from "node:test";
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
      await this.owner.steer(this.id, this.act({ text })).catch((error: unknown) => { if (!(error instanceof TeamError)) throw error; });
      bump(this.counts, "direction:refused");
      return;
    }
    await this.owner.steer(this.id, this.act({ text }));
    this.directions.push(text);
    if (run === undefined) bump(this.counts, "direction:between-cycles");
    else if (this.r.chance(0.5)) bump(this.counts, "direction:in-time");
    else {
      this.w.teams.deliver(run);
      this.late++;
      bump(this.counts, `direction:too-late-${this.standing ? "standing" : "finite"}`);
    }
  }

  protected invariants(goal: ProductGoal, where: string) {
    const ended = !this.standing && goal.cycles.length === RUNS && goal.activeTeamId === undefined;
    if (goal.status !== (ended ? "ready-for-review" : "running")) this.fail("I22", where, `the goal is ${goal.status} and shows ${JSON.stringify(goal.reason)} while its work goes on`);
    const named = goal.events.filter(event => LATE_DIRECTION.test(event.text)).length;
    if (named !== this.late) this.fail("I23", where, `the history names ${named} of ${this.late} directions that came too late`);
    const runs = this.w.teams.launches.filter(item => item.context.id === this.id);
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

export const simulateDelivery = (t: TestContext, seeds: readonly number[], counts: Counts, options: Options = {}) => simulateKind(t, DeliverySim, seeds, counts, options);
