import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  advanceDeliveryReviewLineage, deliveryReviewLineageAtBase, inheritDeliveryReviewLineage, workspaceContributorFamilies,
} from "../packages/host/src/delivery-review.js";
import { chooseIntentChecker } from "../packages/host/src/evaluator-profiles.js";
import { seal, unseal } from "../packages/host/src/vault.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import { assertRelayPlacement, relayPlacement, relayReadiness } from "../packages/host/src/goal-relay-placement.js";
import { assertRelayLaunch, goalRelayIsolation } from "../packages/host/src/goal-relay-isolation.js";
import { intentCheckerPromptSpec } from "../packages/host/src/intent-prompt.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SPRITE_MEMBER_ROLES } from "../packages/host/src/sprites/member-types.js";
import { resolveProviderLimitLaunch } from "../packages/host/src/team-diagnostics.js";
import { setStoredMemberPrompt, teamContext, teamPrompt, teamPromptSpec } from "../packages/host/src/team-prompts.js";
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
  slots.projectContexts.setContext(projectId, "", 1);
  config.projects[0].team = { checks, objective: { intentCheck: "off" } };
  sprites.config.members = { projects: [projectId], roles: [...SPRITE_MEMBER_ROLES] };
  sprites.config.golden!.agy = { version: "1.0.0", installer: ["installer", "{version}"] };
  const history = chain();
  const agy = { ready: () => true };
  Object.assign(sprites, { agy });
  const input = { config, projectContexts: slots.projectContexts, sprites, relayPermissions: fixture.relayPermissions,
    history, projectId, lineup };
  const run = stored.run;
  stored.relayIsolationDigest = relayPlacement(input).isolationDigest;
  Object.assign(run, { lineup, intentCheck: "off", relayApplied: true, goal: { ...goal, parentRunId: history[1].run.id }, steering: [], round: 0 });
  stored.deliveryReviewLineage = inheritDeliveryReviewLineage(history[1].deliveryReviewLineage, history[1].checkHead);
  run.headCommit = run.baseCommit = member.baseCommit = stored.deliveryReviewLineage.headCommit;
  member.modelProfile = author;
  member.provider = author.provider;
  member.taskId = "change";
  run.tasks.push({ id: "change", title: "Reduce latency", instructions: "Keep the wire contract", paths: ["src"], dependsOn: [],
    revision: 1, memberId: member.memberId, status: "running" });
  return { ...fixture, input, run, agy };
}

type BindingFault = "persistence" | "launch" | "history" | "availability";
type RelaySetup = Awaited<ReturnType<typeof setup>>;

function bindingTrace({ input, run }: RelaySetup, seed: number, mutation?: BindingFault) {
  const key = Buffer.alloc(32, 5);
  let n = seed;
  const next = () => (n = (Math.imul(1664525, n) + 1013904223) >>> 0);
  const config = input.config, team = config.projects[0].team!;
  delete team.permissions;
  for (let step = 0; step < 8; step++) {
    const unavailable = (next() & 4) === 0;
    const prior = { ...input.history[0], ...(unavailable && { relayAuthorityDigest: null }) };
    const restored = unseal<typeof prior>(key, "record", seal(key, "record", prior));
    if (mutation === "availability") delete restored.relayAuthorityDigest;
    const result = goalRelayIsolation({ ...input, history: [restored, input.history[1]] });
    assert.equal(result.authorityIntact, !unavailable, "availability");
  }
  const policy = { mode: "coordinator", scope: "Read only the assigned files.", maxDecisions: 2 } as const;
  team.permissions = { ...policy };
  const bound = "a".repeat(64);
  let current: string | undefined = bound, busy = false;
  const permissions = {
    relayAuthorityRequired: () => true,
    relayAuthority: (id: string, prior: readonly string[] = []) => {
      assert.equal(id, projectId);
      return busy && prior.includes(input.history[0].run.id) ? undefined : current;
    },
  };
  const placement = relayPlacement({ ...input, relayPermissions: permissions });
  assert.ok(placement.isolationDigest);
  const original = { run: { ...run, permissions: { ...policy } }, relayAuthorityDigest: bound, relayIsolationDigest: placement.isolationDigest };
  const prior = input.history.map(item => ({ ...item, run: { ...item.run, permissions: { ...policy } }, relayAuthorityDigest: bound }));
  let active = structuredClone(original);
  let lost = false;
  for (let step = 0; step < 64; step++) {
    switch (next() % 8) {
      case 0: current = undefined; break;
      case 1: current = "b".repeat(64); break;
      case 2: current = bound; break;
      case 3: busy = !busy; break;
      case 4: team.permissions.maxDecisions = team.permissions.maxDecisions === 2 ? 3 : 2; break;
      case 5: active.run.permissionsRevokedAt = at; break;
      case 6: active = structuredClone(original); lost = false; break;
      case 7: active.relayAuthorityDigest = ""; lost = true; break;
    }
    active = unseal(key, "record", seal(key, "record", active));
    if (mutation === "persistence") active.relayAuthorityDigest = "c".repeat(64);
    assert.equal(active.relayAuthorityDigest, lost ? "" : bound, "persistence");
    const same: boolean = current === bound && team.permissions.maxDecisions === 2;
    const allowed = () => {
      try { assertRelayPlacement(active, config, input.sprites, permissions); return true; }
      catch (error) {
        assert.ok(error instanceof TeamError && error.code === "relay-isolation-required");
        return false;
      }
    };
    assert.equal(mutation === "launch" || allowed(), same && !lost && !active.run.permissionsRevokedAt, "launch");
    const authority = goalRelayIsolation({ ...input, history: prior, relayPermissions: permissions }).authorityIntact;
    assert.equal(mutation === "history" || authority, same && !busy, "history");
  }
}

test("grant changes and saved permission bindings survive restart", async t => {
  t.diagnostic("seeds 1 through 8");
  const fixture = await setup(t);
  for (let seed = 1; seed <= 8; seed++) bindingTrace(fixture, seed);
  for (const fault of ["persistence", "launch", "history", "availability"] as const)
    assert.throws(() => bindingTrace(fixture, 1, fault), new RegExp(fault));
});

test("a delegated handoff rejects preapproved provider arguments and changed permission modes", async t => {
  const { input } = await setup(t);
  const relayPermissions = { relayAuthorityRequired: () => true, relayAuthority: () => "a".repeat(64) };
  const project = input.config.projects[0];
  input.config.agents = { ...input.config.agents };
  project.team!.permissions = { mode: "coordinator", scope: "Read only the assigned files.", maxDecisions: 2 };
  const launch = () => relayPlacement({ ...input, relayPermissions });
  assert.ok(launch().isolationDigest);
  for (const args of [
    ["--permission-mode=default", "--permission-mode", "bypassPermissions"], ["--allowedTools", "Bash"],
    ["--allowed-tools=Bash"], ["--mode", "auto"], ["--allow-dangerously-skip-permissions"], ["--yolo"],
    ["--print", "--no-session-persistence"],
  ]) {
    input.config.agents.claude = { command: "claude", args };
    assert.equal(launch().isolationDigest, undefined, args.join(" "));
  }
  input.config.agents.claude = { command: "claude", args: ["--permission-mode", "default"] };
  assert.ok(launch().isolationDigest);
  project.team!.permissions.scope = "Read /opt/private/config.";
  assert.ok(launch().reasons.includes("permission-isolation"));
});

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
  input.projectContexts.setContext(projectId, "Do not omit this instruction. Earlier strategy.", 2);
  assert.equal(goalRelayIsolation(input).separableContext, false);
});

test("a treated run never falls back to the local provider, including after reservation or a reviewer switch", async t => {
  const { member, launch, state, services, hostConfig, slots, stored } = await setup(t);
  member.prompt = "Read " + hostConfig.stateDir;
  await assert.rejects(launch, /isolat/i);
  member.prompt = "Read the project";
  slots.projectContexts.setContext(projectId, "Prior state", 2);
  await assert.rejects(launch, /isolat/i);
  slots.projectContexts.setContext(projectId, "", 3);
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

test("a cold Antigravity refresher blocks new handoffs while an admitted Claude member keeps its Sprite", async t => {
  const { agy, input, launch, state, member, sprites } = await setup(t);
  input.config.teams = { workspaceDir: "work", lineup };
  agy.ready = () => false;
  assert.equal(goalRelayIsolation(input).isolatedProvider, false);
  assert.deepEqual(relayReadiness(input), { ready: false, reasons: ["reviewer-isolation"],
    roleBlockers: { reviewer: ["connector-unready"] } });
  const connectors = { ...sprites.config.connectors };
  delete sprites.config.connectors.agyUserInfo;
  await assert.rejects(launch, /isolated/);
  sprites.config.connectors = connectors;
  await launch();
  assert.equal(member.status, "running");
  assert.ok(member.sprite?.name);
  assert.deepEqual(state.hosts, []);
});

test("a queued Antigravity relay waits before reservation and resumes its written Sprite after a cold restart", async t => {
  const { agy, member, stored, launch, state, sprites, options, f } = await setup(t);
  member.role = "reviewer";
  member.provider = reviewer.provider;
  member.modelProfile = reviewer;
  stored.checkHead = member.baseCommit;
  const owner = { kind: "team-member", runId: member.runId, memberId: member.memberId } as const;
  const puts = () => f.calls.filter(call => call.method === "PUT" && call.url.includes("/services/"));
  let ready = false;
  agy.ready = () => ready;
  await launch();
  assert.equal(member.status, "queued");
  assert.match(stored.run.reason ?? "", /Antigravity/);
  assert.equal(sprites.operations.store.get(owner), undefined);
  ready = true;
  f.state.onFork = () => { ready = false; };
  await launch();
  assert.equal(member.status, "queued");
  assert.equal(sprites.operations.store.get(owner)?.phase, "written");
  const name = member.sprite?.name;
  assert.ok(name);
  const restarted = f.reopen();
  sprites.operations = new SpriteLaunches(restarted, new SpriteLaunchStore(f.dir, f.key), options);
  await sprites.operations.recover();
  assert.equal(restarted.launches.recovered, true);
  assert.equal(restarted.ledger.get(name)?.state, "live");
  await launch();
  assert.equal(member.status, "queued");
  assert.equal(sprites.operations.store.get(owner)?.phase, "written");
  assert.equal(puts().length, 0);
  assert.equal(state.sessions.length, 0);
  ready = true;
  await launch();
  assert.equal(member.status, "running");
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].sprite?.name, name);
  assert.equal(state.sessions[0].spritePlan?.provider, "antigravity");
  assert.equal(f.calls.filter(call => call.url.endsWith("/fork")).length, 1);
  assert.equal(puts().length, 1);
  assert.deepEqual(state.hosts, []);
});

test("a rejected relay fallback leaves the queued worker and its prompt unchanged", async t => {
  const { launch, state, stored, member, run } = await setup(t);
  const worker = { ...author, id: "primary", limitFallback: reviewer.id };
  run.lineup = { ...lineup, implementers: [worker] };
  member.modelProfile = worker;
  setStoredMemberPrompt(stored, member, teamPromptSpec(run, member.role, run.tasks[0], undefined, worker.provider, worker));
  const original = structuredClone(member);
  state.limits.push({ provider: worker.provider, detectedAt: at, expiresAt: new Date(Date.now() + 600_000).toISOString(),
    sessionId: "limited", confidence: "corroborated" });
  await assert.rejects(launch, /isolated/);
  assert.deepEqual(member, original);
  assert.deepEqual(run.events, []);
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

test("owner readiness distinguishes incompatible roles and preserves the default intent requirement", async t => {
  const { input } = await setup(t);
  const { config, sprites } = input;
  config.teams = { workspaceDir: "work", lineup };
  const project = config.projects[0];
  assert.deepEqual(relayReadiness(input), { ready: true, reasons: [] });
  config.teams.blackboard = { tools: true };
  assert.deepEqual(relayReadiness({ ...input, entries: { available: () => true } }),
    { ready: false, reasons: ["blackboard-history"] });
  assert.deepEqual(relayReadiness({ ...input, entries: { available: () => false } }), { ready: true, reasons: [] });
  delete config.teams.blackboard;
  project.autonomy = "autonomous";
  project.team = { checks };
  assert.deepEqual(relayReadiness(input), { ready: false, reasons: ["intent-check-isolation"],
    roleBlockers: { "intent-checker": ["role-disabled"] } });
  sprites.config.members!.roles.push("intent-checker");
  assert.deepEqual(relayReadiness(input), { ready: true, reasons: [] });
  const astra = { ...prior, id: "review", model: "gpt-6.3-astra", effort: "xhigh" } as const;
  config.teams.lineup = { ...lineup, reviewer: astra, implementers: [author, { ...prior, tier: "light" }] };
  assert.deepEqual(relayReadiness(input).roleBlockers, { reviewer: ["connectors-missing"], "intent-checker": ["connectors-missing"] });
  const fallback = { ...astra, id: "review-backup" };
  config.teams.lineup = { ...lineup, reviewer: { ...reviewer, limitFallback: fallback.id }, fallbacks: [fallback], evaluators: [fallback] };
  assert.deepEqual(relayReadiness(input).roleBlockers, { reviewer: ["connectors-missing"], "intent-checker": ["connectors-missing"] });
  config.teams.lineup = { ...lineup, evaluators: [author] };
  project.team.objective = { intentCheck: "on" };
  assert.deepEqual(relayReadiness(input).roleBlockers, { "intent-checker": ["no-independent-checker"] });
  const connectors = { ...sprites.config.connectors };
  delete sprites.config.connectors.agyUserInfo;
  config.teams.lineup = lineup;
  assert.deepEqual(relayReadiness(input).roleBlockers, { reviewer: ["connectors-missing"], "intent-checker": ["connectors-missing"] });
  sprites.config.connectors = connectors;
  config.teams.lineup = { ...lineup, reviewer: astra, implementers: [author, { ...prior, tier: "light" }] };
  project.team = { checks, objective: { register: "on" }, delivery: { mode: "merge", repository: "example/engine",
    baseBranch: "main", mergeMethod: "squash" }, permissions: { mode: "coordinator", scope: "Inspect only", maxDecisions: 3 } };
  sprites.config.members!.roles = ["project-manager", "implementer", "scout", "integrator"];
  assert.ok(relayReadiness(input).reasons.includes("project-context"), "changing the delivery repository invalidates the saved context");
  input.projectContexts.setContext(projectId, "", 2);
  const blocked = relayReadiness(input);
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.reasons.sort(), ["delivery-isolation", "intent-check-isolation", "permission-isolation", "reviewer-isolation"]);
  assert.deepEqual(blocked.roleBlockers, { delivery: ["role-disabled", "source-mismatch", "publisher-unavailable"],
    reviewer: ["connectors-missing", "role-disabled"],
    "intent-checker": ["connectors-missing", "role-disabled"] });
  const before = structuredClone(config);
  const { reasons } = relayReadiness({ ...input, projectContexts: { snapshot: () => { throw new Error("missing binding"); } } });
  assert.ok(reasons.includes("project-context"));
  assert.deepEqual(config, before);
  project.team.setup = { command: "sh", args: ["-ec", "npm ci --ignore-scripts && echo unexpected"] };
  assert.ok(relayReadiness(input).reasons.includes("setup-isolation"));
  config.teams.lineup = { ...lineup, implementers: [prior] };
  assert.ok(relayReadiness(input).reasons.includes("worker-isolation"));
  config.teams.lineup = { ...lineup, integrator: reviewer };
  assert.ok(relayReadiness(input).reasons.includes("author-conflict"));
});

test("a held relay refuses a changed check, setup or unapproved writer without a host launch", async t => {
  const { member, launch, state, hostConfig, sprites } = await setup(t);
  state.ready = false;
  await launch();
  assert.ok(member.sprite);
  state.ready = true;
  const team = hostConfig.projects[0].team!;
  team.checks = [{ command: "node", args: ["other.js"] }];
  await assert.rejects(launch, /isolated/);
  team.checks = checks;
  sprites.config.members!.setup = { [projectId]: { command: "npm", args: ["ci", "--ignore-scripts"] } };
  await assert.rejects(launch, /isolated/);
  delete sprites.config.members!.setup;
  member.modelProfile = { ...author, model: "claude-haiku" };
  await assert.rejects(launch, /role assignment/);
  assert.deepEqual(state.sessions, []);
  assert.deepEqual(state.hosts, []);
});

for (const change of ["project binding", "workspace delegation"] as const)
test(`an admitted Sprite cannot start a provider after its ${change} changes`, async t => {
  const { launch, f, slots, state, relayPermissions } = await setup(t);
  f.state.onFork = () => {
    if (change === "project binding") slots.projectContexts.setContext(projectId, "Additional owner instructions", 2);
    else {
      relayPermissions.relayAuthorityRequired = () => true;
      relayPermissions.relayAuthority = () => "d".repeat(64);
    }
  };
  await assert.rejects(launch, /isolated assignment changed/);
  assert.equal(f.calls.some(call => call.method === "PUT" && call.url.includes("/services/")), false);
  assert.deepEqual(state.sessions, []);
  assert.deepEqual(state.hosts, []);
});

test("a restored intent check still requires the current plan and an independent checker", async t => {
  const { input, run, member, stored } = await setup(t);
  const { config, sprites } = input;
  sprites.config.members!.roles.push("intent-checker");
  config.projects[0].team = { checks, objective: { intentCheck: "on" } };
  stored.relayIsolationDigest = relayPlacement(input).isolationDigest;
  run.intentCheck = "on";
  const plan: TeamMember = { ...member, memberId: "manager", role: "project-manager",
    report: { kind: "plan", summary: "Tune the engine", tasks: [] } };
  run.members.push(plan);
  member.role = "intent-checker";
  member.provider = reviewer.provider;
  member.modelProfile = reviewer;
  stored.intentCheck = { status: "checking", planMemberId: plan.memberId, checkerMemberId: member.memberId, revision: run.revision, failures: 0 };
  const launch = () => assertRelayLaunch(structuredClone(stored), member, config, sprites, input.relayPermissions);
  launch();
  plan.provider = reviewer.provider;
  plan.modelProfile = reviewer;
  assert.throws(launch, /independent/);
  plan.provider = author.provider;
  plan.modelProfile = author;
  plan.revision++;
  assert.throws(launch, /independent/);
});

test("a relay accepts the configured fallback label of an independent intent checker", async t => {
  const { input, run, member, stored } = await setup(t);
  const { config, sprites } = input;
  sprites.config.members!.roles.push("intent-checker");
  config.projects[0].team = { checks, objective: { intentCheck: "on" } };
  const primary = { ...reviewer, id: "routed", label: "Routed Claude", model: "claude-opus-4-6-thinking", limitFallback: author.id };
  const alternate = { ...author, label: "Plan checker" };
  const other = { ...author, id: "other" };
  input.lineup = { ...lineup, coordinator: reviewer, implementers: [author, other], evaluators: [primary, alternate, reviewer] };
  const placement = relayPlacement(input);
  assert.deepEqual(placement.reasons, []);
  stored.relayIsolationDigest = placement.isolationDigest;
  run.lineup = placement.lineup;
  run.provider = reviewer.provider;
  run.intentCheck = "on";
  run.status = "planning";
  run.tasks = [];
  delete member.taskId;
  const plan: TeamMember = { ...member, memberId: "manager", role: "project-manager", status: "stopped",
    provider: reviewer.provider, modelProfile: reviewer, report: { kind: "plan", summary: "Tune the engine", tasks: [] } };
  run.members.push(plan);
  stored.intentCheck = { status: "checking", planMemberId: plan.memberId, checkerMemberId: member.memberId, revision: run.revision, failures: 0 };
  const choice = chooseIntentChecker(run.lineup, plan.modelProfile, new Set());
  assert.ok("profile" in choice);
  member.role = "intent-checker";
  member.provider = choice.profile.provider;
  member.modelProfile = choice.profile;
  const built = intentCheckerPromptSpec(member.provider, choice.profile);
  member.prompt = built.prompt;
  const decision = resolveProviderLimitLaunch(run, member, [{ provider: primary.provider, detectedAt: at,
    expiresAt: new Date(Date.now() + 600_000).toISOString(), sessionId: "limited", confidence: "corroborated" }],
    new Set([primary.provider]), plan.memberId, built.promptSections);
  assert.equal(decision.kind, "switch");
  assert.deepEqual(decision.fallback, author);
  const launch = (profile: TeamModelProfile) => assertRelayLaunch(stored, { ...member, provider: profile.provider, modelProfile: profile }, config, sprites, input.relayPermissions);
  launch(decision.fallback);
  launch(alternate);
  assert.throws(() => launch({ ...author, model: "claude-haiku" }), /role assignment/);
  assert.throws(() => launch({ ...author, label: "Unconfigured" }), /role assignment/);
  assert.throws(() => launch(reviewer), /independent/);
  assert.throws(() => launch(other), /independent/);
});

test("an admitted Codex reviewer waits for the login before reservation and again before starting its viewer", async t => {
  const { f, stored, member, run, input, sprites, launch, state } = await setup(t);
  const profile = { ...prior, id: "review", model: "gpt-6.3-astra", effort: "xhigh" } as const;
  const config = input.config;
  config.teams = { workspaceDir: "work", commandPrefix: { command: "env", args: [] } };
  config.agents = { ...config.agents, codex: { command: "/usr/bin/sudo", args: ["-n", "-H", "-u", "agent", "--", "/usr/local/libexec/infinite/codex"] } };
  sprites.config.codexReviewer = { binarySha256: "a".repeat(64), accountSha256: "b".repeat(64) };
  let ready = true;
  Object.assign(sprites, { codex: { ready: () => ready } });
  run.lineup = { ...lineup, reviewer: profile };
  stored.relayIsolationDigest = relayPlacement({ ...input, lineup: run.lineup }).isolationDigest;
  assert.ok(stored.relayIsolationDigest);
  stored.deliveryReviewLineage!.families = ["claude"];
  member.role = "reviewer";
  member.provider = profile.provider;
  member.modelProfile = profile;
  stored.checkHead = member.baseCommit;
  const owner = { kind: "team-member", runId: run.id, memberId: member.memberId } as const;
  ready = false;
  await launch();
  assert.equal(member.status, "queued");
  assert.match(run.reason ?? "", /Codex/);
  assert.equal(sprites.operations.store.get(owner), undefined);
  ready = true;
  f.state.onFork = () => { ready = false; };
  await launch();
  assert.equal(sprites.operations.store.get(owner)?.phase, "written");
  const name = member.sprite?.name;
  assert.ok(name);
  assert.equal(state.sessions.length, 0);
  ready = true;
  await launch();
  assert.equal(state.sessions[0]?.sprite?.name, name);
  assert.equal(state.sessions[0]?.spritePlan?.provider, "codex");
  assert.equal(f.calls.filter(call => call.url.endsWith("/fork")).length, 1);
  assert.deepEqual(state.hosts, []);
});
