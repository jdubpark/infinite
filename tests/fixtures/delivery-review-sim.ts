import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { checkGitDeliveryTrace } from "../../packages/host/src/conformance/check.js";
import { MemoryTraceSink, type ConformanceTracer } from "../../packages/host/src/conformance/trace.js";
import { automaticMergeReviewReason, deliveryReviewLineageAtBase, REVIEWER_FAMILY_REQUIRED } from "../../packages/host/src/delivery-review.js";
import { familyOf } from "../../packages/host/src/permission-families.js";
import type { LinearTrackingView } from "../../packages/host/src/linear-types.js";
import { digest, heldReports, recoveriesUsed } from "../../packages/host/src/team-kernel.js";
import { teamDeliveryBranch } from "../../packages/host/src/team-prompts.js";
import type { TeamBrief, TeamMember, TeamModelProfile, TeamReport } from "../../packages/host/src/team-types.js";
import type { Stored, TeamService } from "../../packages/host/src/teams.js";
import { prepareMemberWorkspace } from "../../packages/host/src/team-workspace.js";
import { rand } from "../outcome-sim-script.js";
import { git, independentDeliveryLineup } from "../team-fixture.js";
import { waitFor } from "../helpers.js";
import { deliveryInternals, movedBaseRecord, type DeliveryStored } from "./team-delivery-record.js";
import { schedulerFixture } from "./team-scheduler.js";
import { unresolvedOperation } from "../../packages/host/src/goal-standing.js";
import type { TeamRun } from "../../packages/host/src/team-types.js";
import { TeamError } from "../../packages/host/src/team-workspace.js";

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
  launch(record: Stored, member: TeamMember): Promise<void>;
};
const scheduler = (service: TeamService) => service as unknown as Scheduler;

async function simulateDelivery(seed: number, fault?: Fault, mode: "invariants" | "trace" = "invariants") {
  const random = rand(seed);
  const f = schedulerFixture();
  const sourceMember = f.run.members[0]!;
  f.run.members = [];
  f.run.headCommit = f.run.baseCommit;
  const delivery = { mode: "merge" as const, repository: "example/app", baseBranch: "main" };
  f.run.branch = `infinite/team-sim-${f.run.id.slice(0, 8)}`;
  f.run.delivery = structuredClone(delivery);
  f.config.agents = { codex: { command: "codex", args: [] }, claude: { command: "claude", args: [] } };
  f.config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["-e", "0"] }], delivery: structuredClone(delivery) };
  (f.config.teams as { publishHeads?: boolean }).publishHeads = false;
  const sink = new MemoryTraceSink();
  let pendingAuthorFamily: Family | undefined;
  const origRecord = sink.record.bind(sink);
  sink.record = (machine, entity, kind, payload) => {
    if (kind === "git.integrate" && pendingAuthorFamily) {
      sink.harness("git-delivery", entity, "git.authored", { head: payload.headAfter as string, family: pendingAuthorFamily });
      pendingAuthorFamily = undefined;
    }
    origRecord(machine, entity, kind, payload);
  };
  f.writeTeam({ deliveryReviewLineage: deliveryReviewLineageAtBase(f.run.baseCommit) });
  sink.harness("git-delivery", f.run.id, "git.policy-set", { policyDigest: digest(delivery), mode: "merge" });
  let service = f.openTeam({ tracer: sink });
  let record = scheduler(service).record(f.run.id);
  const authors = new Set<Family>();
  let accepted: { id: string; head: string; family: Family } | undefined;
  let checked: string | undefined;
  let step = 0;
  function invariants() {
    if (mode === "trace") return;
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
      if (fault === "change-reviewer" && saved.deliveryReviewApproval) {
        if (mode === "trace") {
          const otherFamily: Family = accepted?.family === "claude" ? "gpt" : "claude";
          saved.run.members.push({
            ...sourceMember,
            memberId: "unaccepted-reviewer",
            sessionId: randomUUID(),
            role: "reviewer",
            status: "stopped",
            revision: saved.run.revision,
            provider: profiles[otherFamily].provider,
            modelProfile: profiles[otherFamily],
            baseCommit: saved.run.headCommit!,
            report: { kind: "review", verdict: "approved", summary: "Forged approval." },
          });
        }
        saved.deliveryReviewApproval.reviewerMemberId = "unaccepted-reviewer";
      }
      f.writeRecord("team", f.run.id, saved);
    }
    service = f.openTeam({ tracer: sink });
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
    if (role === "implementer") pendingAuthorFamily = family;
    scheduler(service).consume(record, member);
    await settle();
    invariants();
  }
  async function launchDeliveryMember() {
    const run = record.run, id = randomUUID(), base = run.headCommit!;
    const cwd = await prepareMemberWorkspace(run.workspace, id, base);
    const del: TeamMember = { ...sourceMember, memberId: id, sessionId: randomUUID(), role: "delivery", status: "queued", revision: run.revision,
      provider: profiles.gpt.provider, modelProfile: profiles.gpt, cwd, baseCommit: base };
    run.members.push(del);
    await scheduler(service).launch(record, del);
  }
  try {
    const turns = random.int(2, 3);
    let firstAuthor: Family = "claude";
    for (step = 1; step <= turns; step++) {
      const drawn: Family = step === 1 ? random.pick(["claude", "gpt"] as const) : random.pick(["claude", "gpt", "unknown"] as const);
      if (step === 1) firstAuthor = drawn;
      const author: Family = mode === "trace" && fault === "drop-writer" && step === 2
        ? (firstAuthor === "claude" ? "gpt" : "claude")
        : drawn;
      await report("implementer", author);
      if (random.chance(0.5)) await reopen();
      if (mode === "trace" && fault === "drop-writer" && step === 2) break;
      scheduler(service).check(record);
      await settle();
      checked = record.run.headCommit;
      assert.equal(record.checkHead, checked);
      invariants();
      const reviewer: Family = step === 1 ? author : random.pick(["claude", "gpt"] as const);
      await report("reviewer", reviewer);
      if (mode === "trace" && fault === "skip-family-gate" && step === 1) {
        record.deliveryReviewLineage = { headCommit: record.run.headCommit!, families: ["unrelated"], unknown: false };
        await launchDeliveryMember();
        break;
      }
      await reopen();
      if (mode === "trace" && fault === "change-reviewer" && step === 1) {
        await launchDeliveryMember();
        break;
      }
    }
    const checkedTrace = checkGitDeliveryTrace(sink.steps(), {
      name: fault ? `team-run-sim-delivery-${seed}-${fault}` : `team-run-sim-delivery-${seed}`,
      outcome: "terminal",
      required: fault
        ? [{ kind: fault === "drop-writer" ? "git.lineage" : "git.gate" }]
        : [
            { kind: "git.integrate" },
            { kind: "git.lineage" },
            { kind: "git.check", where: { passed: true } },
            { kind: "git.review", where: { verdict: "approved" } },
            { kind: "git.attempt-observed", where: { present: false } },
          ],
    });
    if (!fault) {
      assert.equal(checkedTrace.ok, true, `seed=${seed} git trace conformance failed: ${JSON.stringify(checkedTrace)}`);
    } else {
      assert.equal(checkedTrace.ok, false, `seed=${seed} fault=${fault} unexpectedly passed trace conformance`);
      assert.equal(checkedTrace.failure.class, "StateMismatch", JSON.stringify(checkedTrace.failure));
      assert.equal(checkedTrace.failure.rule, fault === "drop-writer" ? "GD1a" : "GD1", JSON.stringify(checkedTrace.failure));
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
for (const fault of ["drop-writer", "change-reviewer", "skip-family-gate"] as const) {
  test(`git delivery trace checker catches ${fault} in seeded delivery simulator`, { skip: process.env.TEAM_SIM_SEED !== undefined }, async () => {
    await simulateDelivery(1, fault, "trace");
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

const ENDS = ["before-push", "after-push", "after-pull-request", "after-merge"] as const;
type End = typeof ENDS[number] | "blocked" | "report" | "inspection" | "unlaunched" | "unconfirmed";
type Stop = "pause" | "halt";
type EndFault = "none" | "blocked-report" | "forget-end-time" | "refuse-uncertain-answer" | "require-start" | "refuse-pull-request" | "refuse-inspection" | "refuse-paused"
  | "forget-halt-mark" | "skip-journal" | "save-late-report" | "ignore-incomplete-journal" | "trust-unconfirmed-stop" | "forget-delivered-revision" | "forget-foreign-head" | "forget-refused-inspection"
  | "ignore-closed-gate" | "drop-held-retry" | "lose-stopped-wait" | "mark-unread-report" | "report-every-reading";
const endCounts: Record<string, number> = {};
const endFloors = [...(["merge", "pr"] as const).flatMap(mode => [...ENDS.map(end => `end:${mode}:${end}`), `found:${mode}:open`, `found:${mode}:merged`]),
  "owner-route", "refused-early", "restarted", "uncertain:no-report", "uncertain:blocked", "end:merge:inspection", "end:pr:inspection", "end:merge:unlaunched", "end:merge:unconfirmed",
  "stop:pause", "stop:halt", "reopened:continued", "reopened:inspection", "reopened:paused", "reopened:unlaunched",
  "journal:lost", "journal:damaged", "late:blocked", "late:delivery-reconciliation", "closed:delivery", "closed:pull-request",
  "held:blocked", "held:delivery-reconciliation", "held:restarted", "held:retried", "held:owner-route",
  ...["pause", "halt", "taken-over", "restarted", "gate-opened", "resumed-closed", "resumed-open"].map(name => `stopped-wait:${name}`),
  "linear:read-while-closed", "linear:after-the-gate:inspection", "linear:after-the-gate:blocked"];
const LINEAR: readonly [LinearTrackingView, LinearTrackingView] = [{ status: "synced", issue: { id: "issue-1", identifier: "ABC-1", url: "https://linear.app/example/issue/ABC-1", title: "Deliver the feature",
  description: null, state: { name: "Started", type: "started" }, updatedAt: "2026-01-01T00:00:00.000Z" } }, { status: "pending", reason: "Linear has not answered yet." }];

async function simulateEnds(seed: number, fault?: EndFault, script: readonly End[] = [], scriptedStop?: Stop, scriptedGate: boolean | Stop = false, scriptedLinear = 0) {
  const random = rand(seed), mode = seed % 2 ? "merge" : "pr", continued = seed % 4 === 0, revision = continued ? 2 : 1;
  const f = schedulerFixture({ activeLaunches: true });
  const { run } = f, { id, workspace } = run, source = run.members[0]!;
  const lineup = structuredClone(independentDeliveryLineup), target = { repository: "example/app", baseBranch: "main" };
  const delivery = mode === "pr" ? { mode, ...target } as const : { mode, ...target, mergeMethod: "squash" } as const;
  const author = ["-c", "user.name=Example", "-c", "user.email=dev@example.invalid"];
  writeFileSync(join(workspace, "feature.txt"), "Reviewed feature\n");
  git(workspace, "add", "--", ".");
  git(workspace, ...author, "commit", "-m", "Add the reviewed feature");
  const head = git(workspace, "rev-parse", "HEAD");
  const past = async (role: TeamMember["role"], profile: TeamModelProfile, baseCommit: string, report: TeamReport): Promise<TeamMember> => {
    const member: TeamMember = { ...source, memberId: randomUUID(), sessionId: randomUUID(), revision, role, status: "stopped", provider: profile.provider, modelProfile: profile, baseCommit, report };
    await f.manager.createTeamSession({ requestId: member.sessionId, provider: profile.provider, title: role, prompt: "" }, { runId: id, memberId: member.memberId, revision, role }, workspace);
    f.exitWithoutNativeSession(member.sessionId);
    return member;
  };
  const writer = await past("implementer", lineup.implementers[0]!, run.baseCommit!, { kind: "result", summary: "Added the feature." });
  const reviewer = await past("reviewer", lineup.reviewer, head, { kind: "review", verdict: "approved", summary: "Reviewed the exact integration head." });
  writer.taskId = "feature";
  const url = "https://github.com/example/app/pull/1", branch = `infinite/team-${id}`;
  Object.assign(run, { provider: "codex", lineup, status: "reviewing", revision, headCommit: head, branch, delivery, members: [writer, reviewer],
    tasks: [{ id: "feature", title: "Add the feature", instructions: "Write the file.", agentProfileId: writer.modelProfile!.id, paths: ["feature.txt"], dependsOn: [],
      revision, status: "integrated", memberId: writer.memberId, commit: head }],
    ...(continued ? { pullRequest: { revision: 1, headCommit: run.baseCommit!, pullRequestUrl: url, summary: "Opened for review.", reportedAt: run.createdAt, branch } } : {}),
    review: { verdict: "approved", summary: "Reviewed the exact integration head.", revision } } satisfies Partial<TeamRun>);
  f.config.agents = { codex: { command: "codex", args: [] }, claude: { command: "claude", args: [] }, opencode: { command: "opencode", args: [] } };
  f.config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["-e", "0"] }], delivery };
  f.config.teams!.publishHeads = false;
  f.writeTeam({ checkHead: head, deliveryReviewLineage: { headCommit: head, families: ["claude"], unknown: false },
    deliveryReviewApproval: { reviewerMemberId: reviewer.memberId, revision, round: 0, headCommit: head } });
  const earlier = f.launches.length, foreign = git(workspace, ...author, "commit-tree", `${run.baseCommit}^{tree}`, "-p", run.baseCommit!, "-m", "A head outside the reviewed history");
  let remote: "nothing" | "outdated" | "branch" | "open" | "merged" = continued ? "outdated" : "nothing", merge: { commit: string; cwd: string } | undefined;
  let reads: string[] = [], unanswered: number | undefined;
  const everRead = new Set<string>(), delayed = new Set<string>();
  const tracer: ConformanceTracer = { enabled: true, record: (_machine, _entity, kind, payload) => { if (kind === "git.report") { reads.push(String(payload.memberId)); everRead.add(String(payload.memberId)); } } };
  let service = f.openTeam({ tracer }), record = scheduler(service).record(id), step = 0, worked = 0, owned = true, silent = false, inspected = false;
  const gates = rand(seed + 7919), replies = rand(seed + 104729);
  const setLinear = (steps?: number) => {
    unanswered = steps;
    Object.assign(record.run, { linearTracking: steps !== undefined, linear: steps === undefined ? undefined : LINEAR[steps ? 1 : 0] });
  };
  let held = 0, waiting = false, used = 0, stoppedWait: { how: Stop; haltId: string; steps: number; attempts: number } | undefined;
  const attempts = () => record.run.deliveryRecovery?.attempts ?? 0;
  const setGate = (steps: number) => {
    held = steps;
    const { options } = service as unknown as { options: { audit?: unknown } };
    if (held && fault !== "ignore-closed-gate") options.audit = { gate: { allows: () => false } }; else delete options.audit;
  };
  let created = 0, end: End = "report", reported: TeamReport | undefined, uninvited = false, unconfirmed: string | undefined, mark: { haltId: string; reason: string } | undefined;
  const message = (name: string) => `seed=${seed} step=${step} invariant=${name}`;
  const count = (name: string) => { if (!fault) endCounts[name] = (endCounts[name] ?? 0) + 1; };
  const reopen = async () => {
    await service.close();
    reads = [];
    service = f.openTeam({ tracer }); record = scheduler(service).record(id); setGate(held); setLinear(unanswered);
    count("restarted");
    if (held) count("held:restarted");
  };
  const file = join(f.config.stateDir, "teams", `${id}.sealed`), { createTeamSession, stopTeamSession, events } = f.manager;
  const journal = (state: "complete" | "lost" | "damaged" | "skipped") => {
    f.manager.events = state === "complete" ? events : (_session, after) => {
      if (state === "damaged") throw new Error("This simulated journal line is damaged.");
      return { cursor: state === "skipped" ? Number.MAX_SAFE_INTEGER : after, events: [], more: false };
    };
  };
  f.manager.createTeamSession = async (...args) => {
    if (!owned && (silent || continued)) uninvited = true;
    const index = created++;
    end = script[index] ?? (fault || index > 7 ? "report" : index === 0 ? ENDS[Math.floor((seed - 1) / 2) % ENDS.length]! : inspected && random.chance(0.6) ? "inspection"
      : random.pick([...ENDS, "blocked", "blocked", "report", "inspection", "inspection", "unlaunched", "unconfirmed"] as const));
    owned = false;
    if (end !== "unlaunched" && end !== "unconfirmed") return createTeamSession(...args);
    count(`end:${mode}:${end}`);
    silent = true; inspected = false;
    if (end === "unconfirmed") { unconfirmed = args[0].requestId; await createTeamSession(...args); f.launches.pop(); }
    throw new Error("The session could not be created.");
  };
  f.manager.stopTeamSession = async (...args) => args[0] === unconfirmed ? { ...await f.manager.state(args[0]), status: "unavailable" as const } : stopTeamSession(...args);
  function work(member: TeamMember, index: number): TeamReport | undefined {
    if (index > 0) count(`found:${mode}:${remote}`);
    if (index > 0 && silent) {
      assert.match(member.contextFeedback ?? "", new RegExp(`ended without a report.*does not know what it published.*already merged, that merge is the delivery.*report blocked for a merged pull request: report it with the "${mode === "merge" ? "delivery" : "pull-request"}" kind.*Before any write or publication action, inspect.*never create a duplicate`, "s"));
    }
    assert.equal(/do not report the "pull-request" disposition again/.test(member.contextFeedback ?? ""), inspected, "only the agent after an inspection of an open pull request is told to finish it");
    inspected = false;
    if (continued) assert.ok(member.prompt.includes(`This run continues its pull request ${url} on branch ${branch}`));
    if (end !== "report") count(`end:${mode}:${end}`);
    if (end === "blocked") return { kind: "blocked", summary: "GitHub refused the request." };
    if (end === "before-push") return undefined;
    if (remote === "nothing") remote = "branch";
    if (remote === "outdated") remote = "open";
    if (end === "after-push") return undefined;
    if (remote === "branch") remote = "open";
    if (end === "after-pull-request") return undefined;
    if (end === "inspection" && remote === "open") {
      inspected = mode === "merge";
      return { kind: "delivery-reconciliation", headCommit: head, repository: target.repository, branch, baseHeadCommit: run.baseCommit!, disposition: "pull-request",
        remoteHeadCommit: head, pullRequestUrl: url, summary: "The pull request is open at the reviewed head." };
    }
    if (remote === "open" && (mode === "merge" || end === "after-merge")) {
      remote = "merged";
      merge = { cwd: member.cwd, commit: git(member.cwd, ...author, "commit-tree", `${head}^{tree}`, "-p", run.baseCommit!, "-m", "Merge the reviewed head") };
    }
    if (end === "after-merge") return undefined;
    const evidence = { headCommit: head, pullRequestUrl: url, summary: "GitHub confirmed this pull request." };
    if (mode === "pr") return { kind: "pull-request", ...evidence };
    if (merge!.cwd !== member.cwd) git(member.cwd, "fetch", "--no-tags", "--", merge!.cwd, merge!.commit);
    return { kind: "delivery", ...evidence, mergeCommit: merge!.commit };
  }
  async function ask(waitedMs: number) {
    setLinear();
    const endedAt = record.run.lastActivityAt!, before = structuredClone(record), bytes = readFileSync(file, "utf8");
    const last = record.run.members.find(member => member.memberId === record.deliveryAttempt?.memberId);
    record.run.lastActivityAt = new Date(Date.parse(endedAt) - waitedMs).toISOString();
    try {
      if (fault === "save-late-report" && reported && !record.halt) { last!.report = reported; deliveryInternals(service).save(record as DeliveryStored); }
      if ((!silent || waitedMs > 120_000) && f.manager.events === events && (fault === "refuse-uncertain-answer" && record.run.permissionAgentDecisions?.some(item => item.delivery === "uncertain") ||
          fault === "require-start" && !last?.startedAt || fault === "refuse-pull-request" && record.run.pullRequest || fault === "refuse-paused" && record.run.status === "paused" ||
          fault === "refuse-inspection" && last?.report?.kind === "delivery-reconciliation"))
        throw new TeamError(409, "delivery-reconciliation-unavailable", "This simulated host refuses the delivery end.");
      await service.reconcileDelivery(id, { requestId: randomUUID(), revision, text: "Inspect the remote state and finish the delivery." });
      return undefined;
    } catch (error) {
      assert.ok(error instanceof TeamError && error.code === "delivery-reconciliation-unavailable", String(error));
      record.run.lastActivityAt = endedAt;
      assert.ok(isDeepStrictEqual(record, before) && readFileSync(file, "utf8") === bytes, message("unchanged-record"));
      return error.message;
    }
  }
  try {
    for (step = 1; step <= 150 && !["merged", "ready-for-review"].includes(record.run.status); step++) {
      await deliveryInternals(service).step(record as DeliveryStored);
      await waitFor(() => Promise.resolve(record.pending), pending => !pending || Boolean(pending.failure), 20000);
      assert.equal(record.pending, undefined, `seed=${seed} step=${step} ${JSON.stringify(record.pending?.failure)}`);
      await service.idle();
      assert.ok(!uninvited, message("owner-only"));
      if (held) assert.equal(f.launches.length, earlier + worked, message("closed-gate"));
      if (waiting) assert.ok(record.run.blockCode !== "delivery-reconciliation-required" || record.run.deliveryRecovery?.status === "exhausted" && attempts() === used, message("held-retry"));
      assert.equal(new Set(reads).size, reads.length, message("one-report"));
      const reporter = record.run.members.find(member => member.memberId === record.deliveryAttempt?.memberId);
      if (reporter?.report?.kind === "delivery-reconciliation" && record.run.status !== "paused" && !record.halt) {
        if (unanswered) { if (!everRead.has(reporter.memberId)) delayed.add(reporter.memberId); }
        else assert.ok(everRead.has(reporter.memberId), message("unread-report"));
      }
      for (const memberId of delayed) if (everRead.has(memberId)) { delayed.delete(memberId); if (held) count("linear:read-while-closed"); }
      if (waiting && unanswered && !held && !stoppedWait) {
        if (record.run.recovery?.status === "stopping") count("linear:after-the-gate:blocked");
        else if (reporter?.status === "reported" && everRead.has(reporter.memberId)) count("linear:after-the-gate:inspection");
      }
      if (stoppedWait) {
        assert.deepEqual([f.launches.length, record.run.status, record.halt, service.get(id).held, attempts()], [earlier + worked, "paused", undefined, true, stoppedWait.attempts], message("stopped-wait"));
        if (held === 1) count("stopped-wait:gate-opened");
        if (held) setGate(held - 1);
        if (gates.chance(0.3)) { await reopen(); count("stopped-wait:restarted"); }
        if (stoppedWait.how === "halt" && gates.chance(0.2)) {
          await service.pause(id, { requestId: randomUUID(), revision });
          stoppedWait.how = "pause";
          count("stopped-wait:taken-over");
        }
        if (stoppedWait.steps-- > 0) continue;
        if (gates.chance(0.5)) setGate(gates.int(1, 3));
        const resumed = stoppedWait.how === "halt" ? (await service.haltResume(stoppedWait.haltId, () => undefined, false))[0]?.result
          : await service.resume(id, { requestId: randomUUID(), revision }).then(() => "resumed", String);
        assert.equal(resumed, "resumed", message("stopped-wait"));
        count(`stopped-wait:resumed-${held ? "closed" : "open"}`);
        stoppedWait = undefined;
        continue;
      }
      for (const launch of f.launches.slice(earlier + worked)) {
        if (waiting) {
          assert.equal(attempts(), used + 1, message("held-retry"));
          count("held:retried");
        }
        waiting = false;
        setLinear();
        const member = record.run.members.find(item => item.sessionId === launch.requestId)!;
        assert.equal(record.deliveryAttempt?.memberId, member.memberId);
        assert.ok(launch.prompt.includes(member.contextFeedback ?? ""));
        const own = work(member, worked++), report = own ?? (fault === "blocked-report" ? { kind: "blocked" as const, summary: "The session ended." } : undefined);
        silent = !own; reported = own;
        if (report) f.report(launch.requestId, { requestId: randomUUID(), runId: id, memberId: member.memberId, revision, report });
        const stop = fault ? scriptedStop : random.chance(silent ? 0.4 : own!.kind === "blocked" ? 0.35 : 0.25) && random.pick(["pause", "halt"] as const);
        if (!stop) {
          f.exitWithoutNativeSession(launch.requestId);
          if (own && ["blocked", "delivery-reconciliation"].includes(own.kind) && (fault ? scriptedGate && !waiting : gates.chance(0.9))) {
            setGate(gates.int(3, 6)); waiting = true; used = attempts();
            setLinear(fault ? scriptedLinear : replies.chance(0.3) ? replies.int(2, 4) : 0);
            count(`held:${own.kind}`);
          }
          continue;
        }
        count(`stop:${stop}`);
        if (stop === "pause") await service.pause(id, { requestId: randomUUID(), revision });
        else { mark = { haltId: randomUUID(), reason: "Halted by the owner for this simulation." }; await service.haltPause(mark, () => true); }
      }
      const last = record.run.members.find(member => member.memberId === record.deliveryAttempt?.memberId)!;
      if (record.halt && unconfirmed) {
        if (fault === "trust-unconfirmed-stop") { last.status = "stopped"; record.halt = undefined; unconfirmed = undefined; }
        assert.ok(await ask(121_000), message("unconfirmed-exit"));
        if (random.chance(0.5)) unconfirmed = undefined;
      }
      if (!["blocked", "paused"].includes(record.run.status) || record.halt) {
        const waits = waiting && held && !record.halt && (last?.status === "reported" && everRead.has(last.memberId) || record.run.recovery?.status === "stopping");
        const how = waits && (fault ? typeof scriptedGate === "string" && scriptedGate : gates.chance(0.4) && gates.pick(["pause", "halt"] as const));
        if (how) {
          stoppedWait = { how, haltId: randomUUID(), steps: gates.int(1, 5), attempts: attempts() };
          scriptedGate = true;
          if (how === "pause") await service.pause(id, { requestId: randomUUID(), revision });
          else await service.haltPause({ haltId: stoppedWait.haltId, reason: "Halted by the owner for this simulation." }, () => true);
          if (fault === "lose-stopped-wait") { last.status = "stopped"; record.ownerHalt = undefined; deliveryInternals(service).save(record as DeliveryStored); }
          count(`stopped-wait:${how}`);
          continue;
        }
        if (fault === "drop-held-retry" && last?.status === "reported") { last.status = "stopped"; deliveryInternals(service).save(record as DeliveryStored); }
        if (fault === "mark-unread-report" && unanswered && last?.report) { record.deliveryAttempt!.waiting = true; deliveryInternals(service).save(record as DeliveryStored); }
        if (fault === "report-every-reading" && last?.report) heldReports.delete(last.report);
        if (random.chance(0.3)) await reopen();
        if (held) setGate(held - 1);
        if (unanswered !== undefined) setLinear(unanswered ? unanswered - 1 : !fault && replies.chance(0.3) ? replies.int(3, 6) : 0);
        continue;
      }
      const paused = record.run.status === "paused";
      if (mark) {
        if (fault === "forget-halt-mark") delete record.ownerHalt!.haltId;
        assert.ok(await ask(121_000), message("held-pause"));
        await assert.rejects(service.resume(id, { requestId: randomUUID(), revision }), /This team requires workspace reconciliation/);
        assert.equal((await service.haltResume(mark.haltId, () => undefined, false))[0]?.result, "refused");
        mark = undefined;
      }
      if (paused && last.startedAt) {
        assert.equal(last.report, undefined, "the stop of a paused run reads no report");
        const state = silent || step % 2 ? "damaged" as const : "lost" as const;
        journal(fault === "ignore-incomplete-journal" ? "skipped" : state);
        assert.match(await ask(121_000) ?? "", /could not read the delivery agent's journal/, message("incomplete-journal"));
        journal("complete");
        count(`journal:${state}`);
      }
      if (paused && reported && ["delivery", "pull-request"].includes(reported.kind)) {
        if (fault === "skip-journal") journal("skipped");
        assert.match(await ask(121_000) ?? "", /reported a finished delivery/, message("finished-pause"));
        count(`closed:${reported.kind}`);
        return;
      }
      if (paused && reported) {
        count(`late:${reported.kind}`);
        silent = true; inspected = false;
      }
      const endedAt = record.run.lastActivityAt, command = new RegExp(`infinite team reconcile-delivery ${id} "TEXT"`);
      if (paused) await assert.rejects(service.resume(id, { requestId: randomUUID(), revision }), command);
      else if (silent && last.startedAt || last.report?.kind === "delivery-reconciliation") assert.match(record.run.reason ?? "", command);
      for (let idle = random.int(0, 2); idle > 0; idle--) await deliveryInternals(service).step(record as DeliveryStored);
      if (random.chance(0.5)) await reopen();
      assert.equal(record.run.lastActivityAt, endedAt, "nothing moves the recorded end of a drained run");
      assert.ok(unresolvedOperation(service.get(id), Boolean(record.deliveryAttempt)), "a goal must wait for this delivery");
      if (silent) {
        assert.match(await ask(random.int(0, 99) * 1000 + (fault === "forget-end-time" ? 180_000 : 0)) ?? "", /Try again after \d{4}-/, message("early-request"));
        count("refused-early");
      }
      if (continued) for (const [name, forgotten, change] of [["delivered-revision", "forget-delivered-revision", { revision }], ["foreign-head", "forget-foreign-head", { headCommit: foreign }]] as const) {
        const recorded = record.run.pullRequest!;
        if (fault !== forgotten) record.run.pullRequest = { ...recorded, ...change };
        assert.ok(await ask(121_000), message(name));
        record.run.pullRequest = recorded;
      }
      if (last.report?.kind === "delivery-reconciliation") {
        const { source: accepted } = record.run.recovery!;
        if (fault !== "forget-refused-inspection") record.run.recovery!.source = { ...accepted, memberId: writer.memberId };
        assert.ok(await ask(0), message("refused-inspection"));
        record.run.recovery!.source = accepted;
      }
      const current = record.run.members.find(member => member.memberId === record.deliveryAttempt?.memberId)!;
      const uncertain = fault ? fault === "refuse-uncertain-answer" : random.chance(0.5);
      if (uncertain) {
        (record.run.permissionAgentDecisions ??= []).push({ requestId: randomUUID(), memberId: current.memberId, sessionId: current.sessionId, role: "delivery",
          promptId: 1, at: endedAt!, result: "undeliverable", delivery: "uncertain" });
        count(`uncertain:${silent ? "no-report" : "blocked"}`);
      }
      if (held) {
        assert.match(await ask(silent ? 121_000 : 0) ?? "", /audit gate holds every delivery/, message("closed-gate"));
        count("held:owner-route");
        setGate(0);
      }
      waiting = false;
      assert.equal(await ask(silent ? 121_000 : 0), undefined, message(uncertain ? "uncertain-answer" : "open-route"));
      owned = true;
      count("owner-route");
      for (const [name, reopened] of Object.entries({ continued, inspection: current.report?.kind === "delivery-reconciliation", paused, unlaunched: !current.startedAt }))
        if (reopened) count(`reopened:${name}`);
    }
    const { run: final } = record;
    if (continued) assert.deepEqual([final.pullRequest?.revision, final.pullRequest?.headCommit, final.pullRequest?.branch], [revision, head, branch]);
    assert.equal(final.status, mode === "merge" ? "merged" : "ready-for-review", `seed=${seed} ${final.reason}`);
    assert.equal(record.deliveryAttempt, undefined);
    assert.deepEqual([final.deliveryReceipt?.pullRequestUrl ?? final.pullRequest?.pullRequestUrl, final.deliveryReceipt?.mergeCommit], [url, mode === "merge" ? merge!.commit : undefined]);
  } finally {
    await service.close();
    f.close();
  }
}

test("a delivery agent that ends without a report waits for the owner, who can finish it from any point", { timeout: 300000 }, async t => {
  const seeds = process.env.TEAM_SIM_SEED === undefined ? Array.from({ length: 32 }, (_, index) => index + 1) : [seed];
  t.diagnostic(`delivery end seeds ${seeds.join(",")} (TEAM_SIM_SEED replays one)`);
  for (const value of seeds) await simulateEnds(value);
  t.diagnostic(`delivery end coverage ${JSON.stringify(endCounts)}`);
  if (process.env.TEAM_SIM_SEED !== undefined) return;
  for (const name of endFloors) assert.ok((endCounts[name] ?? 0) > 0, `${name} never ran: the delivery end corpus stopped producing it`);
});
for (const [fault, invariant, seedValue, script, stop, gated, unanswered] of [
  ["mark-unread-report", "unread-report", 1, ["inspection"], undefined, true, 2],
  ["report-every-reading", "one-report", 1, ["inspection"], undefined, true],
  ["ignore-closed-gate", "closed-gate", 1, ["inspection"], undefined, true],
  ["drop-held-retry", "held-retry", 1, ["inspection"], undefined, true],
  ["lose-stopped-wait", "stopped-wait", 1, ["inspection"], undefined, "pause"],
  ["blocked-report", "owner-only", 1, ["before-push"]],
  ["forget-end-time", "early-request", 1, ["before-push"]],
  ["refuse-uncertain-answer", "uncertain-answer", 1, ["before-push"]],
  ["require-start", "open-route", 1, ["unlaunched"]],
  ["trust-unconfirmed-stop", "unconfirmed-exit", 1, ["unconfirmed"]],
  ["refuse-pull-request", "open-route", 4, ["before-push"]],
  ["forget-delivered-revision", "delivered-revision", 4, ["before-push"]],
  ["forget-foreign-head", "foreign-head", 4, ["before-push"]],
  ["refuse-inspection", "open-route", 1, ["inspection", "inspection"]],
  ["forget-refused-inspection", "refused-inspection", 1, ["inspection", "inspection"]],
  ["refuse-paused", "open-route", 1, ["before-push"], "pause"],
  ["forget-halt-mark", "held-pause", 1, ["before-push"], "halt"],
  ["skip-journal", "finished-pause", 1, ["report"], "pause"],
  ["save-late-report", "unchanged-record", 1, ["report"], "pause"],
  ["ignore-incomplete-journal", "incomplete-journal", 1, ["blocked"], "pause"],
] as const satisfies readonly (readonly [EndFault, string, number, readonly End[], Stop?, (true | Stop)?, number?])[]) {
  test(`delivery end simulator catches ${fault} through ${invariant}`, { timeout: 60000, skip: process.env.TEAM_SIM_SEED !== undefined }, async () => {
    await simulateEnds(seedValue, "none", script, stop, gated, unanswered);
    await assert.rejects(simulateEnds(seedValue, fault, script, stop, gated, unanswered), new RegExp(`seed=${seedValue} step=\\d+ invariant=${invariant}`));
  });
}
