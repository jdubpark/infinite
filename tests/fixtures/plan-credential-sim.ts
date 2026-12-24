import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { checkCredentials } from "../../packages/host/src/sprites/guest-input.js";
import { automaticRecoveryLimit } from "../../packages/host/src/team-kernel.js";
import { teamContext } from "../../packages/host/src/team-prompts.js";
import type { Stored } from "../../packages/host/src/teams.js";
import { rand } from "../outcome-sim-script.js";
import { keyHeader, planCredentialReport, planCredentialRun, type PlanCredentialOptions } from "./plan-credential-team.js";

const PLACEMENTS = ["task-instructions", "task-title", "task-id", "brief-title", "brief-problem", "plan-summary",
  "coordinator-direction", "owner-objective", "owner-steering", "nowhere"] as const;
type Placement = (typeof PLACEMENTS)[number];
const KINDS = ["key-header", "access-token", "sprite-token"] as const;
type Kind = (typeof KINDS)[number];
type Fault = "launch-refused-member" | "bump-attempts-on-reopen" | "copy-flagged-into-feedback" | "clear-owner-block-code";
type Force = Partial<{ placement: Placement; kind: Kind; stays: boolean; steer: boolean; reopen: number }>;

const REFUSED_AS_PLAN = new Set<Placement>(["task-instructions", "task-title", "task-id", "brief-title", "brief-problem"]);
const OWNER_TEXT = new Set<Placement>(["owner-objective", "owner-steering"]);
const MAX_STEPS = 400;
const QUIET_STEPS = 10;
const DEFAULT_SEEDS = Array.from({ length: 24 }, (_, index) => index + 1);
const FLOORS = [...PLACEMENTS.map(name => `placement:${name}`), ...KINDS.map(name => `kind:${name}`), "pm:rewrite", "clean-rewrite", "bound",
  "owner-refusal", "steer", "steer:after-bound", "reopen", "reopen:stopping"];
const counts: Record<string, number> = {};

const letters = (salt: number, length: number) => Array.from({ length }, (_, index) => String.fromCharCode(97 + (salt * 5 + index * 3) % 26)).join("");
const shaped = (kind: Kind, salt: number) => kind === "key-header" ? keyHeader()
  : kind === "access-token" ? "gh" + "p_" + letters(salt, 36) : ["fm2", letters(salt, 24)].join("_");

async function simulate(seed: number, fault?: Fault, force: Force = {}) {
  const random = rand(seed);
  const size = PLACEMENTS.length;
  const placement = force.placement ?? PLACEMENTS[((seed - 1) % size + size) % size]!;
  const kind = force.kind ?? KINDS[(seed % KINDS.length + KINDS.length) % KINDS.length]!;
  const drawn = { stays: Array.from({ length: 4 }, () => random.chance(0.7)), steer: random.chance(0.5) };
  const stays = force.stays === undefined ? drawn.stays : drawn.stays.map(() => force.stays!);
  const steerPlanned = force.steer ?? drawn.steer;
  const reopenChance = force.reopen ?? 0.2;
  const refused = REFUSED_AS_PLAN.has(placement), ownerFlagged = OWNER_TEXT.has(placement);
  const counting = !fault && Object.keys(force).length === 0;
  const count = (name: string) => { if (counting) counts[name] = (counts[name] ?? 0) + 1; };
  const flagged: string[] = [];
  let salt = 0, step = 0;
  const message = (name: string) => `seed=${seed} step=${step} invariant=${name}`;
  const flaggedValue = () => {
    const value = placement === "task-id" ? ["fix", "sk", letters(salt, 20)].join("-") : shaped(kind, salt);
    salt++;
    flagged.push(value);
    return value;
  };
  function planOptions(dirty: boolean): PlanCredentialOptions {
    const value = dirty ? flaggedValue() : undefined;
    const text = value ? `The test writes a file that starts with ${value} and checks the pack drops it.`
      : "The test builds credential-shaped data at run time and checks the pack drops it.";
    const title = value ? `Check ${value} handling` : "Check credential handling";
    if (placement === "task-instructions") return { instructions: text };
    if (placement === "task-title") return { taskTitle: title };
    if (placement === "task-id") return value ? { taskId: value } : {};
    if (placement === "brief-title") return { brief: { title, problem: "The context pack must drop credential-shaped data." } };
    if (placement === "brief-problem") return { brief: { title: "Keep the pack free of credentials", problem: text } };
    if (placement === "plan-summary") return { summary: text };
    return {};
  }
  const at = new Date().toISOString();
  const start: PlanCredentialOptions = placement === "coordinator-direction" ? { steering: [{ text: `Direction: ${flaggedValue()}`, revision: 1, at, source: "coordinator" }] }
    : placement === "owner-steering" ? { steering: [{ text: `Use ${flaggedValue()} when you test.`, revision: 1, at }] }
      : placement === "owner-objective" ? { objective: `Deploy with ${flaggedValue()} as the credential.` }
        : placement === "nowhere" ? {} : planOptions(true);
  const r = planCredentialRun(start);
  const id = r.run().id;
  const plans = new Map<number, boolean>([[1, refused]]);
  const fed = new Set<string>(), counted = new Set<string>(), steerRevisions = new Set<number>();
  let applied = false, steered = false, ownerCounted = false, boundPms: number | undefined;

  const flaggedMembers = () => r.run().members.filter(member => ownerFlagged || member.role === "implementer" && plans.get(member.revision) === true);
  const expectSprite = () => {
    const run = r.run();
    return !ownerFlagged && plans.get(run.revision) === false && run.status !== "blocked" &&
      !run.members.some(member => member.role === "implementer" && member.revision === run.revision && r.seen.includes(member.memberId));
  };
  const unfedPlanner = () => r.run().members.some(member => member.role === "project-manager" && member.revision >= 2 && !fed.has(member.memberId) &&
    member.revision === r.run().revision);

  function check() {
    const run = r.run(), recovery = run.recovery, attempts = recovery?.attempts ?? 0;
    const planners = run.members.filter(member => member.role === "project-manager" && member.revision >= 2);
    if (fault === "launch-refused-member" && !applied) {
      const member = flaggedMembers()[0];
      if (member) { applied = true; r.seen.push(member.memberId); }
    }
    const firstPlanner = planners[0];
    if (fault === "copy-flagged-into-feedback" && !applied && firstPlanner) {
      applied = true;
      firstPlanner.contextFeedback = `${firstPlanner.contextFeedback ?? ""} Earlier text: ${flagged[0]}`;
    }
    if (fault === "clear-owner-block-code" && !applied && run.status === "blocked" && run.blockCode === "sprite-launch-failed") {
      applied = true;
      run.blockCode = undefined;
    }
    for (const member of flaggedMembers()) {
      assert.ok(!r.seen.includes(member.memberId), message("never-sent"));
      assert.ok(!r.f.launches.some(launch => launch.requestId === member.sessionId), message("never-sent"));
      assert.equal(member.sprite?.name, undefined, message("never-sent"));
    }
    for (const planner of planners) if (!counted.has(planner.memberId)) {
      counted.add(planner.memberId);
      count(steerRevisions.has(planner.revision) ? "pm:steer" : "pm:rewrite");
    }
    const rewrites = planners.filter(planner => !steerRevisions.has(planner.revision));
    assert.ok(attempts <= automaticRecoveryLimit, message("bounded-rewrites"));
    assert.equal(new Set(planners.map(planner => planner.revision)).size, planners.length, message("bounded-rewrites"));
    assert.equal(attempts, rewrites.length + (recovery?.status === "stopping" ? 1 : 0), message("bounded-rewrites"));
    for (const planner of rewrites) assert.equal(plans.get(planner.revision - 1), true, message("bounded-rewrites"));
    if (!ownerFlagged && ![...plans.values()].some(Boolean)) {
      assert.equal(attempts, 0, message("bounded-rewrites"));
      assert.notEqual(run.status, "blocked", message("bounded-rewrites"));
    }
    if (run.status === "blocked" && run.blockCode === "plan-credential-refused") {
      assert.equal(attempts, automaticRecoveryLimit, message("bounded-rewrites"));
      assert.equal(recovery?.status, "exhausted", message("bounded-rewrites"));
      if (boundPms === undefined) { boundPms = run.members.filter(member => member.role === "project-manager").length; count("bound"); }
      else assert.equal(run.members.filter(member => member.role === "project-manager").length, boundPms, message("bounded-rewrites"));
    } else boundPms = undefined;
    if (ownerFlagged) {
      assert.equal(rewrites.length, 0, message("owner-refusal"));
      assert.equal(attempts, 0, message("owner-refusal"));
      if (run.status === "blocked") {
        assert.equal(run.blockCode, "sprite-launch-failed", message("owner-refusal"));
        if (!ownerCounted) { ownerCounted = true; count("owner-refusal"); }
      }
    }
    for (const text of flagged) {
      for (const planner of planners) {
        assert.ok(!(planner.contextFeedback ?? "").includes(text), message("clean-replan"));
        if (!ownerFlagged) assert.ok(!planner.prompt.includes(text), message("clean-replan"));
      }
      assert.ok(!(run.reason ?? "").includes(text), message("clean-replan"));
      assert.ok(!(recovery?.source.reason ?? "").includes(text), message("clean-replan"));
    }
    if (!ownerFlagged) for (const planner of planners) {
      try { checkCredentials({ prompt: planner.prompt, context: teamContext(run, planner.contextFeedback, undefined, "project-manager") }); }
      catch { assert.fail(message("clean-replan")); }
    }
  }

  async function reopen() {
    const before = r.run().recovery?.attempts, stopping = r.run().recovery?.status === "stopping";
    await r.reopen(fault === "bump-attempts-on-reopen" ? () => {
      const saved = r.f.readRecord<Stored>("team", id);
      if (!applied && saved.run.recovery) {
        applied = true;
        saved.run.recovery.attempts += 1;
        r.f.writeRecord("team", id, saved);
      }
    } : undefined);
    count("reopen");
    if (stopping) count("reopen:stopping");
    assert.equal(r.run().recovery?.attempts, before, message("bounded-rewrites"));
    check();
  }

  async function act() {
    const run = r.run();
    if (steerPlanned && !steered && run.status === "blocked" && !r.stored.pending) {
      steered = true;
      count("steer");
      if (run.blockCode === "plan-credential-refused") count("steer:after-bound");
      await r.teams.steer(run.id, { requestId: randomUUID(), revision: run.revision, text: "Describe the test data in words." });
      steerRevisions.add(r.run().revision);
      return;
    }
    const planner = run.members.find(member => member.role === "project-manager" && member.revision === run.revision && member.revision >= 2 &&
      !fed.has(member.memberId) && r.seen.includes(member.memberId));
    if (!planner || r.stored.pending || run.status !== "planning") return;
    fed.add(planner.memberId);
    const dirty = (refused || placement === "plan-summary") && stays[Math.min(fed.size - 1, stays.length - 1)]!;
    plans.set(run.revision, refused && dirty);
    if (refused && !dirty) count("clean-rewrite");
    r.feedPlan(planner, planCredentialReport(planOptions(dirty)));
  }

  const signature = () => {
    const run = r.run(), stored = r.stored;
    return [run.status, run.revision, run.blockCode, run.recovery?.attempts, run.recovery?.status, run.members.length, stored.halt,
      Boolean(stored.pending), fed.size, steered].join("|");
  };

  try {
    count(`placement:${placement}`);
    count(`kind:${kind}`);
    let quiet = 0, previous = "";
    for (step = 1; step <= MAX_STEPS; step++) {
      const draw = random.next();
      if (draw < (r.run().recovery?.status === "stopping" ? Math.max(reopenChance, 0.6) : reopenChance) && !r.stored.pending) await reopen();
      await r.step();
      await act();
      check();
      const now = signature();
      const outstanding = (unfedPlanner() && !ownerFlagged) || expectSprite() || (steerPlanned && !steered && r.run().status === "blocked");
      quiet = now === previous && !outstanding ? quiet + 1 : 0;
      previous = now;
      if (quiet >= QUIET_STEPS) break;
    }
    assert.ok(quiet >= QUIET_STEPS, message("bounded-rewrites"));
    const run = r.run();
    if (ownerFlagged) {
      assert.equal(run.status, "blocked", message("owner-refusal"));
      assert.equal(run.blockCode, "sprite-launch-failed", message("owner-refusal"));
    } else if (plans.get(run.revision)) {
      assert.equal(run.status, "blocked", message("bounded-rewrites"));
      assert.equal(run.blockCode, "plan-credential-refused", message("bounded-rewrites"));
    } else {
      assert.notEqual(run.status, "blocked", message("clean-replan"));
      assert.ok(run.members.some(member => member.role === "implementer" && member.revision === run.revision && r.seen.includes(member.memberId)), message("clean-replan"));
    }
  } finally {
    await r.teams.close();
    r.f.close();
  }
}

const replay = process.env.TEAM_SIM_SEED;
test("seeded plan credential refusals return the plan to the project manager, stay bounded and never reach the Sprite", { timeout: 600000 }, async t => {
  const seeds = replay === undefined ? DEFAULT_SEEDS : [Number(replay)];
  assert.ok(seeds.every(Number.isSafeInteger), "TEAM_SIM_SEED takes an integer");
  t.diagnostic(`plan credential seeds ${seeds.join(",")} (TEAM_SIM_SEED replays one)`);
  for (const seed of seeds) await simulate(seed);
  t.diagnostic(`plan credential coverage ${JSON.stringify(counts)}`);
  if (replay !== undefined) return;
  for (const name of FLOORS) assert.ok((counts[name] ?? 0) > 0, `${name} never ran: the plan credential corpus stopped producing it`);
});

const base: Force = { placement: "task-instructions", reopen: 0, stays: true, steer: false };
for (const [fault, invariant, force] of [
  ["launch-refused-member", "never-sent", { ...base, kind: "key-header" }],
  ["bump-attempts-on-reopen", "bounded-rewrites", { ...base, kind: "access-token", reopen: 1 }],
  ["copy-flagged-into-feedback", "clean-replan", { ...base, kind: "sprite-token" }],
  ["clear-owner-block-code", "owner-refusal", { ...base, placement: "owner-objective", kind: "key-header" }],
] as const satisfies readonly (readonly [Fault, string, Force])[]) {
  test(`plan credential simulator catches ${fault} through ${invariant}`, { timeout: 120000, skip: replay !== undefined }, async () => {
    await assert.rejects(simulate(1, fault, force), new RegExp(`seed=1 step=\\d+ invariant=${invariant}`));
  });
}
