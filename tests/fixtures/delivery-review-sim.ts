import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { automaticMergeReviewReason, deliveryReviewLineageAtBase, REVIEWER_FAMILY_REQUIRED } from "../../packages/host/src/delivery-review.js";
import { familyOf } from "../../packages/host/src/permission-families.js";
import { recoveriesUsed } from "../../packages/host/src/team-kernel.js";
import { teamDeliveryBranch } from "../../packages/host/src/team-prompts.js";
import type { TeamBrief, TeamMember, TeamModelProfile, TeamReport } from "../../packages/host/src/team-types.js";
import type { Stored, TeamService } from "../../packages/host/src/teams.js";
import { prepareMemberWorkspace } from "../../packages/host/src/team-workspace.js";
import { rand } from "../outcome-sim-script.js";
import { git, independentDeliveryLineup } from "../team-fixture.js";
import { waitFor } from "../helpers.js";
import { deliveryInternals, movedBaseRecord, type DeliveryStored } from "./team-delivery-record.js";
import { schedulerFixture } from "./team-scheduler.js";

const profiles = {
  gpt: { id: "writer-g", label: "Model G", provider: "codex", model: "gpt-6", effort: "high" },
  claude: { id: "writer-c", label: "Model C", provider: "claude", model: "claude-opus", effort: "high" },
  unknown: { id: "undetermined", label: "Unidentified model", provider: "opencode", model: "local/unidentified" },
} satisfies Record<string, TeamModelProfile>;
type Family = keyof typeof profiles;
type Fault = "drop-writer" | "change-reviewer" | "skip-family-gate";
type Scheduler = {
  record(id: string): Stored;
  consume(record: Stored, member: TeamMember): void;
  check(record: Stored): void;
};
const scheduler = (service: TeamService) => service as unknown as Scheduler;

async function simulateDelivery(seed: number, fault?: Fault) {
  const random = rand(seed);
  const f = schedulerFixture();
  const sourceMember = f.run.members[0]!;
  f.run.members = [];
  f.run.headCommit = f.run.baseCommit;
  f.config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["-e", "0"] }] };
  f.writeTeam({ deliveryReviewLineage: deliveryReviewLineageAtBase(f.run.baseCommit) });
  let service = f.openTeam();
  let record = scheduler(service).record(f.run.id);
  const authors = new Set<Family>();
  let accepted: { id: string; head: string; family: Family } | undefined;
  let checked: string | undefined;
  let step = 0;
  function invariants() {
    const message = (name: string) => `seed=${seed} step=${step} invariant=${name}`;
    const lineage = record.deliveryReviewLineage;
    const head = record.run.headCommit!;
    assert.equal(lineage?.headCommit, head, message("writer-history"));
    assert.deepEqual(lineage.families, [...authors].filter(family => family !== "unknown").sort(), message("writer-history"));
    assert.equal(lineage.unknown, authors.has("unknown"), message("writer-history"));
    if (accepted) {
      assert.equal(record.deliveryReviewApproval?.reviewerMemberId, accepted.id, message("accepted-review"));
      assert.equal(record.deliveryReviewApproval?.headCommit, accepted.head, message("accepted-review"));
    }
    const gateLineage = fault === "skip-family-gate" && accepted?.head === head
      ? { ...lineage, families: ["unrelated"], unknown: false } : lineage;
    const reason = automaticMergeReviewReason({ run: { ...record.run, checkHead: record.checkHead }, members: record.run.members,
      approval: record.deliveryReviewApproval, lineage: gateLineage });
    const eligible = Boolean(checked === head && accepted?.head === head && accepted.family !== "unknown" &&
      authors.size && !authors.has("unknown") && !authors.has(accepted.family));
    assert.equal(reason === undefined, eligible, message("independent-checked-head"));
  }
  async function settle() {
    const until = Date.now() + 20_000;
    while (record.pending && !record.pending.failure && Date.now() < until) await delay(10);
    assert.equal(record.pending, undefined, `seed=${seed} unresolved operation ${JSON.stringify(record.pending?.failure)}`);
    await service.idle();
  }
  async function reopen() {
    await service.close();
    if (fault === "drop-writer" || fault === "change-reviewer") {
      const saved = f.readRecord<Stored>("team", f.run.id);
      if (fault === "drop-writer" && saved.deliveryReviewLineage?.families.length) saved.deliveryReviewLineage.families = [];
      if (fault === "change-reviewer" && saved.deliveryReviewApproval) saved.deliveryReviewApproval.reviewerMemberId = "unaccepted-reviewer";
      f.writeRecord("team", f.run.id, saved);
    }
    service = f.openTeam();
    record = scheduler(service).record(f.run.id);
    invariants();
  }
  async function report(role: "implementer" | "reviewer", family: Family) {
    const run = record.run, id = randomUUID(), base = run.headCommit!;
    const cwd = await prepareMemberWorkspace(run.workspace, id, base);
    const member: TeamMember = { ...sourceMember, memberId: id, sessionId: randomUUID(), role, status: "stopped", revision: run.revision,
      provider: profiles[family].provider, modelProfile: profiles[family], cwd, baseCommit: base };
    run.members.push(member);
    if (role === "implementer") {
      const path = `change-${step}.txt`;
      member.taskId = `task-${step}`;
      run.tasks.push({ id: member.taskId, title: "Apply change", instructions: "Update the assigned file", paths: [path], dependsOn: [],
        status: "running", revision: run.revision, memberId: id });
      writeFileSync(join(cwd, path), "Reviewed change\n");
      member.report = { kind: "result", summary: "Updated the assigned file." };
      authors.add(family);
      checked = undefined;
    } else {
      member.report = { kind: "review", verdict: "approved", summary: "Reviewed the checked revision." };
      accepted = { id, head: base, family };
    }
    scheduler(service).consume(record, member);
    await settle();
    invariants();
  }
  try {
    const turns = random.int(2, 3);
    for (step = 1; step <= turns; step++) {
      const author: Family = step === 1 ? random.pick(["claude", "gpt"] as const) : random.pick(["claude", "gpt", "unknown"] as const);
      await report("implementer", author);
      if (random.chance(0.5)) await reopen();
      scheduler(service).check(record);
      await settle();
      checked = record.run.headCommit;
      assert.equal(record.checkHead, checked);
      invariants();
      const reviewer: Family = step === 1 ? author : random.pick(["claude", "gpt"] as const);
      await report("reviewer", reviewer);
      await reopen();
    }
  } finally {
    await service.close();
    f.close();
  }
}


type CarryKind = "clean" | "conflict";
type Disposition = "no-publication" | "owned-branch" | "pull-request";
type CarryFault = "single-parent-carry" | "keep-check-head" | "drop-integrated-head" | "charge-clean-carry" | "drop-carried-writer" | "forget-pull-request" | "drop-carried-brief";
type CarryForce = Partial<{ kind: CarryKind; disposition: Disposition; attempts: number; again: boolean; second: boolean }>;
type Carry = {
  conflict: boolean; oldHead: string; base: string; integrated: boolean; integratorFamily?: string;
  before: { recoveries: number; families: string[]; unknown: boolean };
  pullRequest?: { url: string; branch: string; remoteHead: string };
};
const DISPOSITIONS: readonly Disposition[] = ["no-publication", "owned-branch", "pull-request"];
const LIMIT_REACHED = 2;
const carryCounts: Record<string, number> = {};
const carryFloors = ["kind:clean", "kind:conflict", "disposition:no-publication", "disposition:owned-branch", "disposition:pull-request",
  "clean-carry-prior-2", "base-moved-again", "second-round", "conflict-resolved", "exhausted"];

const carryMutations: Record<CarryFault, (saved: DeliveryStored) => void> = {
  "single-parent-carry": saved => {
    const { run } = saved, head = run.headCommit!;
    const tree = git(run.workspace, "rev-parse", `${head}^{tree}`);
    const single = git(run.workspace, "-c", "user.name=Mutant", "-c", "user.email=mutant@example.invalid", "commit-tree", tree, "-p", run.baseCommit, "-m", "Replace the carry with a single parent commit");
    git(run.workspace, "reset", "--hard", single);
    run.headCommit = single;
    run.deliveryRecovery!.integratedHeadCommit = single;
    saved.deliveryReviewLineage!.headCommit = single;
  },
  "keep-check-head": saved => { saved.checkHead = saved.run.headCommit; },
  "drop-integrated-head": saved => { delete saved.run.deliveryRecovery!.integratedHeadCommit; },
  "charge-clean-carry": saved => { saved.run.deliveryRecovery!.attempts += 1; },
  "drop-carried-writer": saved => { saved.deliveryReviewLineage!.families = saved.deliveryReviewLineage!.families.filter(family => family !== "claude"); },
  "forget-pull-request": saved => { delete saved.run.observedPullRequest; },
  "drop-carried-brief": saved => { delete saved.run.brief; },
};

async function simulateCarry(seed: number, fault?: CarryFault, force: CarryForce = {}) {
  const random = rand(seed);
  const pair = ((seed - 1) % 6 + 6) % 6;
  const drawn = { attempts: random.pick([0, 1, 2]), again: random.chance(0.5), extra: [random.chance(0.5), random.chance(0.5), random.chance(0.5)], second: random.chance(0.5) };
  const kind: CarryKind = force.kind ?? (pair % 2 === 0 ? "clean" : "conflict");
  const disposition: Disposition = force.disposition ?? DISPOSITIONS[Math.floor(pair / 2)]!;
  const prior = force.attempts ?? drawn.attempts, again = force.again ?? drawn.again, second = force.second ?? drawn.second;
  const brief: TeamBrief = { title: "Carry the reviewed change", problem: "Main moved after review.", dataShape: "No data change.",
    evidence: [{ source: "tests/fixtures/delivery-review-sim.ts", observation: "The simulator moves main after review." }],
    acceptance: Array.from({ length: random.int(1, 3) }, (_, index) => `Criterion ${index + 1} holds on the carried head.`),
    expectedOutcome: "Delivery merges the carried head.", uiChanges: random.chance(0.5) };
  const reviewEvidence = { acceptance: brief.acceptance.map((_, index) => ({ criterion: index + 1, verdict: "verified" as const, evidence: "The carried head passed its checks." })),
    ...(brief.uiChanges ? { uiEvidence: "Inspected the affected flow on the carried head." } : {}) };
  const h = await movedBaseRecord();
  let step = 0, stage: "carried" | "checked" | "approved" = "carried", pushed = false, applied = false;
  let carry: Carry | undefined;
  const counting = !fault && Object.keys(force).length === 0;
  const count = (name: string) => { if (counting) carryCounts[name] = (carryCounts[name] ?? 0) + 1; };
  const message = (name: string) => `seed=${seed} step=${step} invariant=${name}`;
  const observed = disposition === "pull-request" ? `https://github.com/example/app/pull/${seed}` : undefined;
  function invariants() {
    if (!carry) return;
    const { run, stored } = h, head = run.headCommit!, recovery = run.deliveryRecovery;
    const parents = git(run.workspace, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1);
    if (!carry.conflict || carry.integrated) {
      assert.deepEqual(parents, [recovery?.carriedFromHeadCommit, run.baseCommit], message("carry-ancestry"));
      assert.equal(recovery?.carriedFromHeadCommit, carry.oldHead, message("carry-ancestry"));
    }
    assert.equal(run.baseCommit, carry.base, message("carry-ancestry"));
    if (stage !== "approved") {
      const reason = automaticMergeReviewReason({ run: { ...run, checkHead: stored.checkHead }, members: run.members, approval: stored.deliveryReviewApproval, lineage: stored.deliveryReviewLineage });
      assert.ok(stage === "checked" || stored.checkHead !== head, message("carry-recheck"));
      assert.equal(run.review, undefined, message("carry-recheck"));
      assert.equal(reason, REVIEWER_FAMILY_REQUIRED, message("carry-recheck"));
    }
    const integrators = run.members.filter(member => member.role === "integrator" && member.revision === run.revision);
    if (!carry.conflict) {
      assert.equal(integrators.length, 0, message("carry-route"));
      assert.equal(recovery?.integratedHeadCommit, head, message("carry-route"));
    } else {
      assert.equal(integrators.length, 1, message("carry-route"));
      assert.equal(integrators[0]!.baseCommit, run.baseCommit, message("carry-route"));
      if (carry.integrated) assert.equal(recovery?.integratedHeadCommit, head, message("carry-route"));
      else assert.equal(head, run.baseCommit, message("carry-route"));
    }
    assert.equal(recoveriesUsed(run), carry.before.recoveries + (carry.conflict ? 1 : 0), message("carry-allowance"));
    const lineage = stored.deliveryReviewLineage;
    const families = new Set(carry.before.families);
    if (carry.integrated && carry.integratorFamily) families.add(carry.integratorFamily);
    assert.equal(lineage?.headCommit, head, message("carry-writers"));
    assert.deepEqual(lineage?.families, [...families].sort(), message("carry-writers"));
    assert.equal(lineage?.unknown, carry.before.unknown || carry.integrated && carry.integratorFamily === undefined, message("carry-writers"));
    assert.deepEqual(run.brief, brief, message("carry-brief"));
    if (stage === "approved") assert.deepEqual(run.review?.acceptance, reviewEvidence.acceptance, message("carry-brief"));
    if (carry.pullRequest) {
      const seen = run.observedPullRequest;
      assert.equal(seen?.pullRequestUrl, carry.pullRequest.url, message("carry-pull-request"));
      assert.equal(seen?.branch, carry.pullRequest.branch, message("carry-pull-request"));
      assert.equal(seen?.headCommit, carry.pullRequest.remoteHead, message("carry-pull-request"));
      assert.equal(teamDeliveryBranch(run), carry.pullRequest.branch, message("carry-pull-request"));
      if (!pushed) assert.equal(h.remoteRef(carry.pullRequest.branch), seen?.headCommit, message("carry-pull-request"));
    }
  }
  const check = () => { step++; invariants(); };
  async function reopen() {
    const mutate = fault && !applied ? (saved: DeliveryStored) => { applied = true; carryMutations[fault](saved); } : undefined;
    await h.reopen(mutate);
    check();
  }
  async function round(number: 1 | 2, member: TeamMember): Promise<boolean> {
    const run = h.run, oldHead = run.headCommit!;
    const conflict = kind === "conflict" && number === 1;
    const first = h.moveMain(conflict ? { "delivery-fixture.txt": "Main wrote this file with other content.\n" }
      : { [`upstream-${seed}${number === 2 ? "-second" : ""}.txt`]: "Main moved after review.\n" });
    const moveAgain = again && number === 1;
    const confirmed = moveAgain ? h.moveMain({ [`upstream-${seed}-again.txt`]: "Main moved again before the refresh.\n" }) : first;
    h.setMirrorHead(confirmed);
    const lineage = h.stored.deliveryReviewLineage!;
    const before = { recoveries: recoveriesUsed(run), families: [...lineage.families], unknown: lineage.unknown };
    const branch = teamDeliveryBranch(run) ?? run.branch;
    const common = { kind: "delivery-reconciliation" as const, headCommit: oldHead, repository: "example/app", branch, baseHeadCommit: first };
    const report: TeamReport = disposition === "no-publication" ? { ...common, disposition, summary: "Nothing was opened and the base moved." }
      : disposition === "owned-branch" ? { ...common, disposition, remoteHeadCommit: oldHead, summary: "The branch holds the reviewed head and the base moved." }
        : { ...common, disposition, remoteHeadCommit: oldHead, pullRequestUrl: h.run.observedPullRequest?.pullRequestUrl ?? observed!, summary: "The pull request is open at the reviewed head and the base moved." };
    member.report = report;
    deliveryInternals(h.teams).consume(h.stored, member);
    if (conflict && before.recoveries >= LIMIT_REACHED) {
      await waitFor(() => Promise.resolve(h.stored.pending), pending => pending === undefined || Boolean(pending.failure), 60000);
      await h.teams.idle();
      step++;
      assert.equal(h.stored.pending?.failure?.code, "delivery-recovery-exhausted", message("carry-allowance"));
      assert.equal(h.run.status, "blocked", message("carry-allowance"));
      assert.equal(h.run.blockCode, "delivery-recovery-exhausted", message("carry-allowance"));
      assert.equal(recoveriesUsed(h.run), before.recoveries, message("carry-allowance"));
      assert.equal(h.run.revision, 1, message("carry-allowance"));
      return false;
    }
    await h.settle();
    carry = { conflict, oldHead, base: confirmed, integrated: false, before,
      ...(disposition === "pull-request" ? { pullRequest: { url: report.pullRequestUrl!, branch, remoteHead: oldHead } } : {}) };
    stage = "carried"; pushed = false;
    check();
    await reopen();
    return true;
  }
  try {
    h.run.deliveryRecoveryAttempts = prior;
    h.run.brief = structuredClone(brief);
    deliveryInternals(h.teams).save(h.stored);
    count(`kind:${kind}`); count(`disposition:${disposition}`);
    if (!await round(1, h.member)) { count("exhausted"); return; }
    if (kind === "clean" && prior === LIMIT_REACHED) count("clean-carry-prior-2");
    if (again) count("base-moved-again");
    if (kind === "conflict") {
      const integrator = h.run.members.find(member => member.role === "integrator" && member.revision === h.run.revision)!;
      writeFileSync(join(integrator.cwd, "delivery-fixture.txt"), "Resolved content that keeps both sides.\n");
      integrator.status = "stopped";
      integrator.report = { kind: "result", summary: "Resolved the conflicting file." };
      deliveryInternals(h.teams).consume(h.stored, integrator);
      await h.settle();
      count("conflict-resolved");
      carry!.integrated = true;
      carry!.integratorFamily = integrator.modelProfile && familyOf(integrator.modelProfile);
      check();
    }
    await h.publish(); check();
    if (drawn.extra[0]) await reopen();
    await h.check(); stage = "checked"; check();
    if (drawn.extra[1]) await reopen();
    await h.approve(independentDeliveryLineup.reviewer, reviewEvidence); stage = "approved"; check();
    if (drawn.extra[2]) await reopen();
    if (second) {
      count("second-round"); count(`second-round:${disposition}`);
      const member = await h.deliveryMember();
      check();
      if (carry?.pullRequest) {
        git(h.run.workspace, "push", h.remote, `${h.run.headCommit}:refs/heads/${carry.pullRequest.branch}`);
        pushed = true;
        carry.pullRequest.remoteHead = h.run.headCommit!;
      }
      await round(2, member);
    }
  } finally { await h.f.close(); }
}

const seed = Number(process.env.TEAM_SIM_SEED ?? 1);
test("seeded team delivery preserves exact authorship and review across restarts", { timeout: 120000 }, async t => {
  const seeds = process.env.TEAM_SIM_SEED === undefined ? [1, 2, 7, 13] : [seed];
  t.diagnostic(`delivery receipt seeds ${seeds.join(",")} (TEAM_SIM_SEED replays one)`);
  for (const value of seeds) await simulateDelivery(value);
});
for (const [fault, invariant] of [["drop-writer", "writer-history"], ["change-reviewer", "accepted-review"], ["skip-family-gate", "independent-checked-head"]] as const) {
  test(`delivery simulator catches ${fault} through ${invariant}`, { skip: process.env.TEAM_SIM_SEED !== undefined }, async () => {
    await assert.rejects(simulateDelivery(1, fault), new RegExp(`seed=1 step=1 invariant=${invariant}`));
  });
}

test("seeded moved-base carries keep ancestry, recheck, route, allowance, writers, pull request and brief", { timeout: 600000 }, async t => {
  const seeds = process.env.TEAM_SIM_SEED === undefined ? [1, 2, 3, 4, 5, 6] : [seed];
  t.diagnostic(`carry seeds ${seeds.join(",")} (TEAM_SIM_SEED replays one)`);
  for (const value of seeds) await simulateCarry(value);
  t.diagnostic(`carry coverage ${JSON.stringify(carryCounts)}`);
  if (process.env.TEAM_SIM_SEED !== undefined) return;
  for (const name of carryFloors) assert.ok((carryCounts[name] ?? 0) > 0, `${name} never ran: the carry corpus stopped producing it`);
});
const cleanCarry: CarryForce = { kind: "clean", disposition: "no-publication", attempts: 0, again: false, second: false };
for (const [fault, invariant, seedValue, force] of [
  ["single-parent-carry", "carry-ancestry", 1, cleanCarry],
  ["keep-check-head", "carry-recheck", 1, cleanCarry],
  ["drop-integrated-head", "carry-route", 1, cleanCarry],
  ["charge-clean-carry", "carry-allowance", 1, { ...cleanCarry, attempts: 2 }],
  ["drop-carried-writer", "carry-writers", 1, cleanCarry],
  ["forget-pull-request", "carry-pull-request", 5, { ...cleanCarry, disposition: "pull-request" }],
  ["drop-carried-brief", "carry-brief", 1, cleanCarry],
] as const satisfies readonly (readonly [CarryFault, string, number, CarryForce])[]) {
  test(`moved-base carry simulator catches ${fault} through ${invariant}`, { timeout: 300000, skip: process.env.TEAM_SIM_SEED !== undefined }, async () => {
    await assert.rejects(simulateCarry(seedValue, fault, force), new RegExp(`seed=${seedValue} step=\\d+ invariant=${invariant}`));
  });
}
