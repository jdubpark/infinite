import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { latestReviewed } from "../../packages/host/src/goal-standing.js";
import type { ProductGoal } from "../../packages/host/src/goal-types.js";
import type { TeamView } from "../../packages/host/src/team-types.js";
import type { TeamService } from "../../packages/host/src/teams.js";
import type { Project } from "../../packages/host/src/types.js";
import { bump, type Counts } from "../outcome-sim-script.js";
import { type Held, type Options, simulateKind, StandingSim } from "./goal-survival-sim.js";
import { standing } from "./verdict-goals.js";

const LOSSES = ["removed", "directory", "forgotten", "moved", "receipts", "pins"] as const;
const LEFT_STANDING: readonly (string | undefined)[] = [undefined, "removed", "directory"];
type Cycle = { run: string; cycle: number; parent?: string; reviewed?: true; reported?: true; merged?: true; delivery?: true; older?: true; unchanged?: true; lost?: typeof LOSSES[number] };
type Winner = { run: string; id: string; key: string; gap: number };
type Decision = { cycle?: Cycle; lost?: Cycle; policy: boolean };

const commitOf = (name: string) => createHash("sha1").update(name).digest("hex");

class BaseSim extends StandingSim {
  protected override readonly steady = this.seed % 8 === 0;
  protected override readonly sealed = true;
  protected override readonly rounds = this.steady ? 160 : 50;
  protected override readonly amounts = this.steady ? [1] : [0, 1, 1, 1, 1, 1, 1, 2];
  protected override readonly slowPass = 0.15;
  protected override readonly stray = 0;
  private readonly setting = this.steady ? "best" : this.r.pick([undefined, "latest", "best", "best", "best"] as const);
  private readonly project = this.enroll();
  private readonly history: Cycle[] = [];
  private readonly folded = new Set<string>();
  private readonly unchanged = new Map<string, string>();
  private olderHost = false;
  private aside?: Held["best"];
  private winner?: Winner;
  private gone?: Cycle;
  private filled?: string;

  private enroll(): Project {
    const { config, teams, create } = this.w, first = config.projects[0]!, project: Project = { ...structuredClone(first), id: `base-${this.seed}` };
    project.team = { ...project.team!, optimizationRelay: { mode: "shadow" } };
    config.projects.push(project);
    const createForGoal: TeamService["createForGoal"] = async (request, context, _lineup, _tracking, _autonomy, gate) => {
      if (teams.launches.some(item => item.request.requestId === request.requestId)) return create(request, context);
      const from = this.history.find(item => item.run === context.parentRunId);
      this.check("I20", !from?.lost, "create", `cycle ${context.cycle} starts from cycle ${from?.cycle}, which is lost: ${from?.lost}`);
      const parent = from && teams.get(from.run), startCommit = parent?.status === "merged" ? parent.deliveryReceipt!.mergeCommit : undefined;
      gate?.(parent?.headCommit, startCommit);
      const team = await create(request, context), baseCommit = startCommit ?? parent?.headCommit ?? commitOf("project");
      if (from && this.r.chance(0.12)) this.unchanged.set(team.id, baseCommit);
      teams.settle(team.id, "planning", { baseCommit, delivery: structuredClone(project.team!.delivery), workspace: config.stateDir });
      return teams.get(team.id);
    };
    Object.assign(teams, { createForGoal });
    return project;
  }

  protected override create() {
    const goal = standing();
    return { ...goal, projectId: this.project.id, standing: { ...goal.standing!, ...(this.setting === undefined ? {} : { base: this.setting }) } };
  }

  protected override headOf(run: string) { return this.unchanged.get(run) ?? commitOf(run); }

  protected override silent() { return this.r.chance([...this.passes.values()].some(pass => pass.state === "pending") ? 0.6 : 0.1); }

  private check(invariant: string, holds: boolean, where: string, message: string) {
    if (!holds && (this.options.watch ?? invariant) === invariant) this.fail(invariant, where, message);
  }

  private get chooses() { return this.setting === "best" && !this.olderHost; }

  private get reviewed() { return this.history.filter(item => item.reviewed); }

  private lineOf(run: string | undefined): Cycle[] {
    const line: Cycle[] = [];
    for (let at = this.history.find(item => item.run === run); at; at = this.history.find(item => item.run === at!.parent)) line.push(at);
    return line;
  }

  private proof(item: Cycle): Winner | undefined {
    const [metric, ...others] = this.metrics, pass = this.passes.get(item.run), gap = metric && pass?.gaps.get(metric.id);
    return !others.length && gap && gap.key === this.keyOf(metric) && pass.state === "ready" && LEFT_STANDING.includes(item.lost) ? { run: item.run, id: metric.id, ...gap } : undefined;
  }

  private credit(item: Cycle) {
    const next = this.chooses ? this.proof(item) : undefined, { winner } = this;
    if (!next) return;
    const same = winner?.id === next.id && winner.key === next.key;
    bump(this.counts, !same ? "winner:first" : next.gap < winner.gap ? "winner:closer" : next.gap === winner.gap ? "winner:tie" : "winner:kept");
    if (!same || next.gap <= winner.gap) this.winner = next;
  }

  private decide(): Decision {
    const latest = this.reviewed.at(-1), best = this.history.find(item => item.run === this.winner?.run), policy = this.project.team!.delivery !== undefined;
    if (!this.chooses || !best || best === latest) return { cycle: latest, policy };
    const again = this.proof(best), later = this.reviewed.find(item => item.cycle > best.cycle && (item.delivery || item.older));
    const why = this.folded.has(best.run) ? "folded" : policy ? "policy" : later ? later.older ? "older-host" : "delivered" : again?.id !== this.winner!.id || again.key !== this.winner!.key || again.gap !== this.winner!.gap ? best.lost ?? "criterion" : best.lost;
    if (why) bump(this.counts, `loss-seen:${why}`);
    return why ? { cycle: latest, lost: best, policy } : { cycle: best, policy };
  }

  protected override approval(run: string): Partial<TeamView> {
    const item = this.history.find(value => value.run === run)!;
    item.reviewed = true;
    if (this.w.observations.get(run)!.some(value => value.state === "value")) item.reported = true;
    if (this.w.teams.get(run).delivery?.mode !== "merge" || this.r.chance(0.3)) return {};
    item.merged = true;
    bump(this.counts, "cycle:merged");
    return { status: "merged", deliveryReceipt: { mergeCommit: commitOf(`merge ${run}`) } } as Partial<TeamView>;
  }

  protected override async events() {
    if (this.steady && this.history.length > 8) { this.drift = [-1, 0, 1, 1, 1]; this.leap = 1; }
    if (!this.steady && this.r.chance(0.35)) this.lose();
    if (!this.steady) this.policy(0.03, 0.12);
    if (this.setting === "best" && this.r.chance(this.olderHost ? 0.3 : !this.steady ? 0.04 : this.history.length > 62 ? 0.1 : 0)) this.changeHost();
    const filled = [...this.passes].filter(([, pass]) => pass.state === "pending" && this.r.chance(0.3)).filter(([run]) => this.finish(run)).map(([run]) => this.history.find(item => item.run === run)!);
    const before = this.reviewed.length;
    await super.events();
    for (const item of filled) this.credit(item);
    this.filled = filled[0]?.run;
    if (this.reviewed.length > before) this.credit(this.reviewed.at(-1)!);
  }

  private changeHost() {
    const stored = this.held, { goal: { standing: setting }, best } = stored;
    this.olderHost = !this.olderHost;
    bump(this.counts, this.olderHost ? "host:older" : "host:newer");
    if (this.olderHost) { delete setting!.base; delete stored.best; this.aside = best; }
    else { setting!.base = "best"; if (this.aside) stored.best = this.aside; }
    this.internals.save(stored);
  }

  private finish(run: string): boolean {
    const pass = this.passes.get(run)!, at = this.history.findIndex(item => item.run === run), latest = this.reviewed.at(-1)!.run === run;
    pass.state = "ready";
    this.w.receipts.set(run, pass.receipts);
    const newest = this.history[at]!.reported === true && !this.history.slice(at + 1).some(item => item.reported);
    bump(this.counts, !newest ? "pass:late-after-a-newer-value" : latest ? "pass:late" : "pass:late-for-an-older-cycle");
    return newest && latest;
  }

  protected override outside(saved: Held) {
    if (this.launched.length > this.history.length) return;
    const { lost } = this.decide();
    if (saved.launch && lost) { this.gone = lost; this.winner = undefined; bump(this.counts, "start:withdrawn-after-a-loss"); }
    if (this.steady || !this.r.chance(0.5)) return;
    if (this.r.chance(0.6)) this.lose();
    else this.policy(0.5, 0.5);
  }

  private policy(on: number, off: number) {
    const team = this.project.team!, target = { repository: "example/fixture", baseBranch: "main" };
    if (!this.r.chance(team.delivery ? off : on)) return;
    bump(this.counts, `policy:${team.delivery ? "removed" : "added"}`);
    if (team.delivery) delete team.delivery;
    else team.delivery = this.r.chance(0.5) ? { mode: "pr", ...target } : { mode: "merge", mergeMethod: "squash", ...target };
  }

  private lose() {
    const others = this.reviewed.slice(0, -1).filter(item => !item.lost && item.run !== this.filled);
    const best = others.find(item => item.run === this.winner?.run), item = best ?? (others.length && this.r.chance(0.1) ? this.r.pick(others) : undefined), how = this.r.pick(LOSSES);
    if (!item) return;
    const { teams, receipts, pins } = this.w, { status } = teams.get(item.run);
    item.lost = how;
    if (how === "removed") teams.settle(item.run, status, { workspaceRemovedAt: new Date().toISOString() });
    else if (how === "directory") teams.settle(item.run, status, { workspace: join(this.w.config.stateDir, "missing") });
    else if (how === "forgotten") teams.forget(item.run);
    else if (how === "moved") teams.settle(item.run, status, { headCommit: commitOf(`repair ${item.run}`) });
    else (how === "pins" ? pins : receipts).delete(item.run);
    bump(this.counts, `lost:${how}`);
  }

  protected override invariants(goal: ProductGoal, where: string) {
    if (!this.options.watch) super.invariants(goal, where);
    const started = this.launched.slice(this.history.length);
    this.check("I6", started.length < 2, where, "one step started two runs");
    for (const run of started) this.noted(run, where);
    for (const run of started) this.started(run, goal, where);
    this.kept(goal, where);
    if (this.setting !== "best") this.check("I18", !("best" in this.held) && goal.cycles.every(cycle => !("startedFrom" in cycle)), where, "a goal that starts from the latest reviewed cycle keeps fields of the other setting");
  }

  private kept(goal: ProductGoal, where: string) {
    const { best } = this.held, winner = this.olderHost ? undefined : this.winner, latest = this.reviewed.at(-1), listed = new Set(goal.cycles.map(cycle => cycle.teamId));
    const say = (value?: { run: string; gap: number }) => value ? `cycle ${this.history.find(item => item.run === value.run)?.cycle} with the gap ${value.gap}` : "no cycle";
    this.check("I16", best?.run === winner?.run && best?.criterion === winner?.id && best?.gap === winner?.gap, where, `the goal keeps ${say(best)}; the reference keeps ${say(winner)}`);
    for (const item of this.history) {
      const needed = item === latest || item.run === winner?.run || item.run === goal.activeTeamId;
      this.check("I16", !needed || listed.has(item.run) || this.folded.has(item.run), where, `cycle ${item.cycle} can be the next parent and was folded`);
      this.check("I16", this.internals.retainsTeamRun(item.run) === needed, where, `cycle ${item.cycle} ${needed ? "can be the next parent and its run is not retained" : "cannot be the next parent and its run is retained"}`);
      if (!listed.has(item.run)) this.folded.add(item.run);
      else if (item.run === winner?.run && goal.cycles.findIndex(cycle => cycle.teamId === item.run) < goal.cycles.length - 50) bump(this.counts, "kept:cycle-beyond-50");
    }
  }

  private noted(run: string, where: string) {
    const { context } = this.w.teams.launches.find(item => item.request.requestId === run)!, [first = "", ...rest] = context.previousWork;
    const note = /^This checkout starts from the commit of cycle (\d+)\. It does not contain the changes of cycles? ([\d, ]+)\.$/.exec(first);
    const listed = new Set((note ? rest : [first, ...rest]).flatMap(line => /^Feature (\d+): /.exec(line)?.[1] ?? []).map(Number));
    const line = this.lineOf(context.parentRunId), end = line.find(item => this.folded.has(item.run) || item.delivery || item.older)?.cycle ?? 0, named: number[] = [];
    for (const item of this.reviewed.filter(value => listed.has(value.cycle) && !line.includes(value))) {
      const why = item.cycle < end ? "not-known" : item.unchanged ? "unchanged" : item.cycle < line[0]!.cycle ? "earlier" : "later";
      if (["earlier", "later"].includes(why) && this.chooses) named.push(item.cycle);
      bump(this.counts, `absent:${why}`);
    }
    const want = `${named.length ? line[0]!.cycle : undefined}: ${named.join(", ")}`, seen = `${note?.[1]}: ${note?.[2] ?? ""}`;
    this.check("I21", seen === want, where, `the note of cycle ${context.cycle} says "${seen}"; the reference says "${want}"`);
  }

  private started(run: string, goal: ProductGoal, where: string) {
    const { context } = this.w.teams.launches.find(item => item.request.requestId === run)!, parent = context.parentRunId, { baseCommit, delivery } = this.w.teams.get(run);
    const from = this.history.find(item => item.run === parent), latest = this.reviewed.at(-1), want = this.decide(), lost = want.lost ?? this.gone, relay = this.held.relay!.recent.at(-1)!;
    this.check("I15", latest === undefined ? parent === undefined : from?.reviewed === true, where, `cycle ${context.cycle} starts from ${from ? `cycle ${from.cycle}, which has no review` : "no known cycle"}`);
    this.check("I15", baseCommit === (from ? from.merged ? commitOf(`merge ${from.run}`) : this.headOf(from.run) : commitOf("project")), where, `cycle ${context.cycle} has the base commit ${baseCommit}, which is not the commit of cycle ${from?.cycle}`);
    this.check("I17", relay.requestId === run && relay.parentRunId === parent && relay.baseCommit === (from && baseCommit), where, `cycle ${context.cycle} starts from ${parent} at ${baseCommit} and its relay decision names ${relay.parentRunId} at ${relay.baseCommit}`);
    this.check("I18", this.setting === "best" || parent === latest?.run, where, `cycle ${context.cycle} starts from cycle ${from?.cycle}; the latest reviewed cycle is ${latest?.cycle}`);
    this.check("I19", !want.policy || parent === latest?.run, where, `cycle ${context.cycle} starts from cycle ${from?.cycle} although the project has a delivery policy; the latest reviewed cycle is ${latest?.cycle}`);
    const line = this.lineOf(parent);
    for (const item of this.reviewed) this.check("I19", !(item.delivery || item.older) || line.includes(item), where, `cycle ${context.cycle} starts from cycle ${from?.cycle}, which does not contain cycle ${item.cycle} of the time with a delivery policy or an older host`);
    this.check("I20", parent === want.cycle?.run, where, `cycle ${context.cycle} starts from cycle ${from?.cycle}; the reference starts from cycle ${want.cycle?.cycle}`);
    const texts = goal.events.map(event => event.text), begin = texts.findLastIndex(text => text.startsWith(`Started feature ${context.cycle - 1}.`));
    const losses = texts.slice(begin + 1).filter(text => text.endsWith(" The goal goes on from the latest reviewed cycle."));
    this.check("I20", losses.length === (lost ? 1 : 0) && losses.every(text => text.startsWith(`${this.folded.has(lost!.run) ? "A folded cycle" : `Cycle ${lost!.cycle}`} had the best trusted value and is no longer a base. `) && !new RegExp(`cycle ${context.cycle}\\b`, "i").test(text)), where,
      `before cycle ${context.cycle} the goal says ${JSON.stringify(losses)}; the reference lost ${lost ? `cycle ${lost.cycle}` : "no cycle"}`);
    if (want.lost) this.winner = undefined;
    bump(this.counts, lost ? "start:best-gone" : want.cycle === undefined ? "start:first" : want.cycle !== latest ? "start:earlier" : `start:latest-${this.setting ?? "unset"}`);
    this.gone = undefined;
    this.history.push({ run, cycle: context.cycle, ...(parent === undefined ? {} : { parent }), ...(delivery ? { delivery: true } : {}), ...(this.olderHost ? { older: true } : {}), ...(this.unchanged.has(run) ? { unchanged: true } : {}) });
  }

  protected override reference(goal: ProductGoal, where: string) {
    if (!this.options.watch) super.reference(goal, where);
    if (goal.status !== "running" || goal.activeTeamId || !goal.cycles.length) return;
    const seen = this.owner.get(this.id).nextBase, want = this.decide(), latest = latestReviewed(goal.cycles)?.cycle;
    this.check("I20", seen?.cycle === (this.chooses ? want.cycle?.cycle : undefined), where, `the goal's read names cycle ${seen?.cycle}; the reference names ${want.cycle?.cycle}`);
    const reason = want.lost ? /^It is the latest reviewed cycle\. (?:Cycle \d+|A folded cycle) had the best trusted value and is no longer a base\. / : want.cycle?.cycle === latest ? /^It is the latest reviewed cycle\.$/ : /^It has the trusted value closest to the bound\.$/;
    if (seen) this.check("I20", reason.test(seen.reason), where, `the goal's read gives the reason "${seen.reason}"`);
  }
}

export async function simulateBase(t: TestContext, seeds: readonly number[], counts: Counts, options: Options = {}) {
  const sync = fs.fsyncSync;
  const use = (value: typeof sync) => { fs.fsyncSync = value; syncBuiltinESMExports(); };
  use(() => {});
  try { return await simulateKind(t, BaseSim, seeds, counts, options); }
  finally { use(sync); }
}
