import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  advanceDeliveryReviewLineage, deliveryReviewLineageAtBase, inheritDeliveryReviewLineage, workspaceContributorFamilies,
} from "../packages/host/src/delivery-review.js";
import { goalRelayIsolation } from "../packages/host/src/goal-relay-isolation.js";
import { SPRITE_MEMBER_ROLES } from "../packages/host/src/sprites/member-types.js";
import { teamContext, teamPrompt } from "../packages/host/src/team-prompts.js";
import type { TeamGoalContext, TeamLineup, TeamMember, TeamModelProfile, TeamRun } from "../packages/host/src/team-types.js";
import { launcherFixture, projectId } from "./fixtures/sprite-launcher.js";

const at = "2026-01-01T00:00:00.000Z";
const author = { id: "worker", label: "Worker", model: "claude-sonnet", effort: "high", provider: "claude", tier: "strong" } as const;
const reviewer = { id: "review", label: "Reviewer", model: "gemini-pro", effort: "high", provider: "antigravity", tier: "strong" } as const;
const prior = { id: "previous", label: "Prior worker", model: "gpt-5", effort: "high", provider: "codex", tier: "strong" } as const;
const lineup: TeamLineup = { coordinator: author, implementers: [author], integrator: author, reviewer };
const checks = [{ command: "node", args: ["protected/check.js"] }];
const goal: TeamGoalContext = { id: randomUUID(), cycle: 3, revision: 1, allowedPaths: ["src"], successCriteria: "Meet owner target",
  nonGoals: ["Keep serialization"], evidence: ["Preserve compatibility"], deadlineAt: at, maxMembers: 11, previousWork: [] };

function chain() {
  let lineage = deliveryReviewLineageAtBase("a".repeat(40));
  let parentRunId: string | undefined;
  return [prior, author].map((profile, i) => {
    const id = randomUUID(), baseCommit = lineage.headCommit, headCommit = (i === 0 ? "b" : "c").repeat(40);
    const member = (role: TeamMember["role"], modelProfile: TeamModelProfile): TeamMember => ({
      runId: id, memberId: randomUUID(), role, revision: 1, status: "stopped", provider: modelProfile.provider, modelProfile,
      title: role, cwd: `cycles/${i}/${role}`, prompt: "", sessionId: randomUUID(), stopRequestId: randomUUID(), startedAt: at, cursor: 0,
      baseCommit: role === "reviewer" ? headCommit : baseCommit,
    });
    const writer = member("implementer", profile), independent = member("reviewer", reviewer);
    writer.taskId = "edit";
    writer.report = { kind: "result", summary: "Old strategy" };
    independent.report = { kind: "review", verdict: "approved", summary: "Checked the change." };
    const run: TeamRun = {
      id, projectId, provider: "claude", workspace: `cycles/${i}`, baseCommit, headCommit, branch: "main", title: "Measure",
      objective: "Reduce latency", revision: 1, status: "ready-for-review", createdAt: at, updatedAt: at, parallelism: 1, round: 0,
      goal: { ...goal, cycle: i + 1, parentRunId }, members: [writer, independent],
      tasks: [{ id: "edit", paths: ["src"], title: "Change", instructions: "Edit", status: "integrated", revision: 1,
        dependsOn: [], memberId: writer.memberId, commit: headCommit }],
      steering: [], decisions: [], checks: [], events: [], review: { verdict: "approved", revision: 1, summary: "Checked." },
    };
    lineage = advanceDeliveryReviewLineage(inheritDeliveryReviewLineage(lineage, baseCommit), {
      headBefore: baseCommit, headAfter: headCommit, contributorFamilies: workspaceContributorFamilies(run, writer),
    });
    parentRunId = id;
    return { run, deliveryReviewLineage: lineage, checkHead: headCommit,
      deliveryReviewApproval: { reviewerMemberId: independent.memberId, revision: 1, round: 0, headCommit } };
  });
}

async function setup(t: TestContext) {
  const fixture = await launcherFixture(t);
  const { hostConfig: config, slots, sprites, member, stored } = fixture;
  slots.projectContexts.setContext(projectId, "", 1, slots.projectContexts.context(projectId).bindingId!);
  config.projects[0].team = { checks, objective: { intentCheck: "off" } };
  sprites.config.members = { projects: [projectId], roles: [...SPRITE_MEMBER_ROLES] };
  sprites.config.golden!.agy = { version: "1.0.0", installer: ["installer", "{version}"] };
  const history = chain();
  const input = { config, projectContexts: slots.projectContexts, sprites: { config: sprites.config, agy: { ready: () => true } },
    history, projectId, lineup };
  const run = stored.run;
  Object.assign(run, { lineup, relayApplied: true, goal: { ...goal, parentRunId: history[1].run.id }, steering: [], round: 0 });
  stored.deliveryReviewLineage = inheritDeliveryReviewLineage(history[1].deliveryReviewLineage, history[1].checkHead);
  run.headCommit = run.baseCommit = member.baseCommit = stored.deliveryReviewLineage.headCommit;
  member.modelProfile = author;
  member.provider = author.provider;
  member.taskId = "change";
  run.tasks.push({ id: "change", title: "Reduce latency", instructions: "Keep the wire contract", paths: ["src"], dependsOn: [],
    revision: 1, memberId: member.memberId, status: "running" });
  return { ...fixture, input, run };
}

test("the guest receives only the approved goal and current assignment after a launch retry", async t => {
  const { input, run, member, launch, state, f } = await setup(t);
  assert.deepEqual(goalRelayIsolation(input), { isolatedCheckout: true, isolatedProvider: true, completeHistory: true,
    independentReview: true, authorityIntact: true, separableContext: true });
  run.goal!.previousWork = ["Old strategy"];
  run.goal!.criteria = [{ criterion: "c0", check: "Previous assessment", status: "not-met" }];
  run.steering.push({ text: "No network access", revision: 1, at });
  run.decisions.push({ id: "policy", revision: 1, memberId: member.memberId, question: "Change the format?", options: [],
    answer: "Format change denied", answeredBy: "owner", createdAt: at });
  run.checks.push({ command: checks[0], startedAt: at, finishedAt: at, revision: 1, status: "passed", output: "Measured score" });
  const project = { checks, optimizationRelay: { mode: "auto", calibration: "Private policy" } };
  const history = [{ id: "prior", revision: 1, promptId: 1, status: "complete", cause: "Prior diagnosis", action: "inspect",
    decision: "unknown", consequence: "unknown", execution: "unknown", at }] as const;
  const original = structuredClone(run);
  for (const role of SPRITE_MEMBER_ROLES) {
    const task = role === "implementer" ? run.tasks[0] : undefined;
    const prompt = teamPrompt(run, role, task, undefined, run.provider, author, project, [...history], false, "Advisory memory");
    const context = teamContext(run, undefined, project, role, [...history], "Advisory memory");
    for (const text of [prompt, JSON.stringify(context)]) {
      assert.doesNotMatch(text, /Old strategy|Previous assessment|Measured score|Prior diagnosis|Advisory memory|Private policy|maxMembers|deadlineAt|relayApplied/);
      for (const marker of ["Meet owner target", "Keep serialization", "No network access", "Format change denied", "Preserve compatibility"])
        assert.ok(text.includes(marker), role + " must receive " + marker);
    }
    assert.deepEqual(context.configuredProject, { checks });
    if (role === "implementer") member.prompt = prompt;
  }
  const ordinary = teamContext({ ...original, relayApplied: undefined }, undefined, project, "project-manager", [...history], "Advisory memory");
  assert.deepEqual(ordinary, teamContext({ ...original, relayApplied: undefined }, undefined, { checks }, "project-manager", [...history], "Advisory memory"));
  assert.equal(ordinary.advisoryMemory, "Advisory memory");
  assert.deepEqual(run.goal, original.goal);
  assert.deepEqual(run.checks, original.checks);
  state.ready = false;
  await launch();
  assert.equal(state.sessions.length, 0);
  state.ready = true;
  await launch();
  assert.ok(member.sprite?.name);
  assert.deepEqual(state.hosts, []);
  const spec = f.streams.find(({ command }) => command.argv.at(-1)?.endsWith("/launch.json"));
  const context = f.streams.find(({ command }) => command.argv.at(-1) === ".git/infinite-team-context.json");
  assert.ok(spec && context);
  for (const text of [spec.bytes.toString(), context.bytes.toString()]) {
    assert.match(text, /Keep the wire contract/);
    assert.match(text, /Format change denied/);
    assert.doesNotMatch(text, /Old strategy|Previous assessment|Measured score|Advisory memory|deadlineAt|maxMembers/);
  }
});

test("a handoff requires a complete contributor chain, independent review and separable authority", async t => {
  const { input } = await setup(t);
  const [older, current] = input.history;
  assert.equal(goalRelayIsolation({ ...input, history: [current] }).completeHistory, false);
  assert.equal(goalRelayIsolation({ ...input, history: [older, { ...current,
    deliveryReviewLineage: { ...current.deliveryReviewLineage, families: ["claude"] } }] }).completeHistory, false);
  const writer = older.run.members[0];
  writer.modelProfile = undefined;
  assert.equal(goalRelayIsolation(input).completeHistory, false);
  writer.modelProfile = prior;
  current.run.members[1].modelProfile = prior;
  assert.equal(goalRelayIsolation(input).independentReview, false);
  current.run.members[1].modelProfile = reviewer;
  assert.equal(goalRelayIsolation({ ...input, lineup: { ...lineup, reviewer: author } }).independentReview, false);
  older.run.steering.push({ text: "No network access", revision: 1, at });
  assert.equal(goalRelayIsolation(input).authorityIntact, false);
  older.run.steering = [];
  writer.permissionBlocked = { code: "locked", at };
  assert.equal(goalRelayIsolation(input).authorityIntact, false);
  writer.permissionBlocked = undefined;
  assert.equal(goalRelayIsolation({ ...input, sprites: undefined }).isolatedProvider, false);
  assert.equal(goalRelayIsolation({ ...input, lineup: { ...lineup, escalations: [prior] } }).isolatedProvider, false);
  input.sprites.config.members!.roles = ["implementer"];
  assert.equal(goalRelayIsolation(input).isolatedProvider, false);
  input.projectContexts.setContext(projectId, "Do not omit this instruction. Earlier strategy.", 2, input.projectContexts.context(projectId).bindingId!);
  assert.equal(goalRelayIsolation(input).separableContext, false);
});

test("a treated run never falls back to the local provider, including after reservation or a reviewer switch", async t => {
  const { member, launch, state, services, hostConfig, slots, stored } = await setup(t);
  member.prompt = "Read " + hostConfig.stateDir;
  await assert.rejects(launch, /isolat/i);
  member.prompt = "Read the project";
  slots.projectContexts.setContext(projectId, "Prior state", 2, slots.projectContexts.context(projectId).bindingId!);
  await assert.rejects(launch, /isolat/i);
  slots.projectContexts.setContext(projectId, "", 3, slots.projectContexts.context(projectId).bindingId!);
  member.role = "reviewer";
  stored.checkHead = member.baseCommit;
  await assert.rejects(launch, /independent/i);
  member.role = "implementer";
  state.ready = false;
  await launch();
  assert.ok(member.sprite);
  services.sprites = undefined;
  await assert.rejects(launch, /isolat/i);
  assert.deepEqual(state.sessions, []);
  assert.deepEqual(state.hosts, []);
});

test("a replacement on a new checkout retains every possible contributor to the relayed task", () => {
  const { run } = chain()[0];
  run.relayApplied = true;
  const first = run.members[0];
  const next = { ...first, memberId: randomUUID(), cwd: "new/checkout", modelProfile: author, provider: author.provider };
  run.members.push(next);
  assert.deepEqual(workspaceContributorFamilies(run, next), ["gpt", "claude"]);
  assert.deepEqual(workspaceContributorFamilies({ ...run, relayApplied: undefined }, next), ["claude"]);
});
