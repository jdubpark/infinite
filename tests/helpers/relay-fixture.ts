import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { metricObserver } from "../../packages/host/src/check-observations.js";
import {
  advanceDeliveryReviewLineage, deliveryReviewLineageAtBase, inheritDeliveryReviewLineage, workspaceContributorFamilies,
} from "../../packages/host/src/delivery-review.js";
import { intentCheckPin, startMode } from "../../packages/host/src/evaluator-profiles.js";
import { canonicalJson } from "../../packages/host/src/evidence/crypto.js";
import { formatPreviousWork } from "../../packages/host/src/goal-cycle-digest.js";
import { permissionHistory } from "../../packages/host/src/goal-relay-authority.js";
import type { RelayEvidenceInput } from "../../packages/host/src/goal-relay-evidence.js";
import { goalRelayIsolation } from "../../packages/host/src/goal-relay-isolation.js";
import { beginRelay, prepareRelay } from "../../packages/host/src/goal-relay-launch.js";
import { optimizationRelaySchema, relayProfileDigest, type RelayProfile } from "../../packages/host/src/goal-relay-policy.js";
import type { ProductGoal } from "../../packages/host/src/goal-types.js";
import { Manager } from "../../packages/host/src/manager.js";
import { createGoalObjective, creationGate, goalRecordDigest, goalRecordPort, type GoalHolder } from "../../packages/host/src/objective-goals.js";
import { commandDigest, inputPinPaths, parseGoalCreateBody } from "../../packages/host/src/objective-input.js";
import { applyIntentReport } from "../../packages/host/src/objective-intent.js";
import { readStoredRecord } from "../../packages/host/src/objective-record.js";
import { pinReaderOf } from "../../packages/host/src/pin-reader.js";
import { pinDigest } from "../../packages/host/src/pin-result.js";
import { ProjectSourceService } from "../../packages/host/src/project-source.js";
import { SpriteChecks } from "../../packages/host/src/sprites/check-run.js";
import { spritesConfigSchema } from "../../packages/host/src/sprites/config.js";
import { SpriteLaunches, type LaunchOptions } from "../../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../../packages/host/src/sprites/launch-store.js";
import { goldenImage, MemberImages, MemberPlans } from "../../packages/host/src/sprites/member-source.js";
import { AgyTokenRefresher } from "../../packages/host/src/sprites/provider-tokens.js";
import type { SpritesService } from "../../packages/host/src/sprites/service.js";
import { collectIntegrationData } from "../../packages/host/src/team-consumer.js";
import { validateGoalTaskCriterionRefs } from "../../packages/host/src/team-goal-criteria.js";
import { registerPin, TeamRegister } from "../../packages/host/src/team-register.js";
import {
  teamGoalContextSchema, teamLineupSchema, teamProjectSchema, teamTaskPlanSchema, type TeamMember, type TeamModelProfile, type TeamRun,
} from "../../packages/host/src/team-types.js";
import { prepareMemberWorkspace, prepareTeamWorkspace, prepareTeamWorkspaceFromMirror, teamGitArgs, teamGitEnvironment } from "../../packages/host/src/team-workspace.js";
import type { Stored } from "../../packages/host/src/teams.js";
import { connectors } from "../fixtures/sprite-launcher.js";
import { schedulerFixture } from "../fixtures/team-scheduler.js";
import { waitFor } from "../helpers.js";
import { permissionAgentFixture } from "./permission-agent.js";
import { fixture } from "../sprite-launch-fake.js";

const now = () => new Date().toISOString();
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const command = { command: "node", args: ["measure.mjs", "inputs.json"] };
const coordinator = { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus", tier: "strong", effort: "high" };

async function relaySprites(t: TestContext, projectId: string) {
  const sprite = await fixture(t);
  sprite.config.golden!.agy = { version: "1.0.0", installer: ["install-agy", "{version}"] };
  const agyTokenCommand = [process.execPath, "-e",
    "console.log(JSON.stringify({access_token: crypto.randomUUID(), expiry: new Date(Date.now() + 3600000).toISOString()}))"];
  const config = spritesConfigSchema.parse({ ...sprite.config, members: { projects: [projectId] }, connectors, agyTokenCommand });
  const agy = new AgyTokenRefresher({ command: agyTokenCommand, api: { setConnectorToken: async () => {} },
    connectorIds: [connectors.agyCloudCode, connectors.agyUserInfo] });
  t.after(() => agy.close());
  await agy.refresh();
  await sprite.host.gate.refresh();
  const options: LaunchOptions = {};
  const sprites = {
    ...sprite.host, config, agy, golden: sprite.golden,
    checks: new SpriteChecks({ ...sprite.host, config, golden: sprite.golden }),
    operations: new SpriteLaunches(sprite.host, new SpriteLaunchStore(sprite.dir, sprite.key), options),
    images: new MemberImages(), plans: new MemberPlans(sprite.dir, sprite.key),
    bindMembers(sources: LaunchOptions) { Object.assign(options, sources); },
  } as unknown as SpritesService;
  t.after(() => sprites.operations.close());
  return { sprites, state: sprite.state, streams: sprite.streams, commands: sprite.commands };
}

export async function relayFixture(t: TestContext, options: {
  setup?: true; mixed?: true; delivery?: true; delegation?: "workspace" | "coordinator" | "late";
} = {}) {
  const f = schedulerFixture({ activeLaunches: true });
  t.after(() => f.close());
  const project = f.config.projects[0]!, root = f.config.teams!.workspaceDir;
  const { sprites, state, streams, commands } = await relaySprites(t, project.id);
  const lineup = teamLineupSchema.parse({
    coordinator, integrator: coordinator,
    implementers: [{ id: "worker", label: "Worker", provider: "claude", model: "claude-sonnet", tier: "light", effort: "high" }],
    reviewer: { id: "reviewer", label: "Reviewer", provider: "antigravity", model: "gemini-pro", tier: "strong", effort: "high" },
  });
  f.config.agents = { claude: { command: "claude", args: ["--print"] }, antigravity: { command: "agy", args: [] } };
  if (options.mixed) {
    sprites.config.members!.roles.push("intent-checker");
    lineup.implementers.push({ id: "sol", label: "Sol", provider: "codex", model: "gpt-6.2-sol", tier: "light", effort: "high" });
    f.config.agents.codex = { command: "codex", args: [] };
  }
  const setup = options.setup ? { command: "npm", args: ["ci", "--ignore-scripts"] } : undefined;
  const imageSetup = options.setup ? { command: "sh", args: ["-ec", "npm ci --ignore-scripts && npm rebuild node-pty --nodedir=/usr/local"] } : undefined;
  if (imageSetup) sprites.config.members!.setup = { [project.id]: imageSetup };
  f.config.sprites = sprites.config;
  f.config.teams = { ...f.config.teams!, lineup, storageFloor: { inodes: 0, bytes: 0 } };
  project.source = { mode: "github", repository: "example/engine", baseBranch: "main" };
  f.config.source = { remoteOverrides: { [project.id]: project.path } };
  project.autonomy = "autonomous";
  project.team = teamProjectSchema.parse({ checks: [command], setup,
    objective: { prompts: "on", register: "on", ...(!options.mixed && { intentCheck: "off" }), evaluator: "off" } });
  if (options.delivery) project.team.delivery = { mode: "merge", repository: project.source.repository, baseBranch: "main", mergeMethod: "squash" };
  const { checks: configured, objective, delivery } = project.team;
  const { mode: autonomy } = startMode(project, lineup);
  assert.equal(autonomy, "autonomous");
  const slots = new Manager(f.config, f.key);
  const { projectContexts } = slots;
  Object.assign(f.manager, { projectContexts, withSpriteSlot: slots.withSpriteSlot.bind(slots) });
  const localMirrorConfig = { ...f.config };
  const source = new ProjectSourceService(localMirrorConfig, { running: async () => true });
  const agent = permissionAgentFixture(project);
  t.after(() => agent.close());
  const enroll = (direction: string) => agent.delegation.delegate("workspace-one", { requestId: randomUUID(), direction }, { deviceId: "owner-device" });
  if (options.delegation && options.delegation !== "workspace")
    project.team.permissions = { mode: "coordinator", scope: "Inspect only the assigned engine.", maxDecisions: 3 };
  if (options.delegation && options.delegation !== "late") enroll("Inspect files for the task.");
  const openTeam = () => {
    const services = { sprites, source };
    const teams = f.openTeam(services);
    teams.usePermissionAgent(agent);
    return teams;
  };
  const readPins = pinReaderOf(source, () => undefined);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", teamGitArgs(cwd, args), { cwd, encoding: "utf8",
    env: teamGitEnvironment() }).trim();
  const commit = (cwd: string, value: number) => {
    writeFileSync(join(cwd, "engine.txt"), String(value));
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "Record the engine change");
    return git(cwd, "rev-parse", "HEAD");
  };
  writeFileSync(join(project.path, "measure.mjs"), [
    'import { readFileSync } from "node:fs";',
    'const { weight } = JSON.parse(readFileSync(process.argv[2], "utf8"));',
    'console.log("infinite-metric latency", Number(readFileSync("engine.txt", "utf8")) * weight);',
  ].join("\n"));
  writeFileSync(join(project.path, "inputs.json"), JSON.stringify({ weight: 1 }));
  const initial = commit(project.path, 125);
  assert.equal((await source.refresh(project.id)).mirrorHead, initial);
  const image = await goldenImage(sprites, project.id, { baseCommit: initial, cwd: project.path }, () => {}, undefined, imageSetup);
  assert.equal(image.status, "ready");

  async function makeGoal() {
    const successCriteria = "At most 100 ms";
    const { goal: { requestId, ...fields }, criteria, promote } = parseGoalCreateBody({
      requestId: randomUUID(), projectId: project.id, title: "Improve the engine", objective: "Reduce latency",
      successCriteria, allowedPaths: ["engine.txt"], maxRuns: 4, maxMembers: 20, parallelism: 4,
      criteria: [{ statement: successCriteria, check: { kind: "metric", run: command, name: "latency" },
        threshold: { kind: "bound", atMost: 100, unit: "ms" }, pins: command.args }], promote: true,
    });
    assert.ok(criteria);
    creationGate(project, criteria, promote);
    const pins = await readPins(project.id, inputPinPaths(criteria));
    const createdAt = now(), deadlineAt = new Date(Date.parse(createdAt) + fields.maxMinutes * 60000).toISOString();
    const goal: ProductGoal = { ...fields, id: requestId, revision: 1, createdAt, updatedAt: createdAt, deadlineAt, ceilingAt: deadlineAt,
      maxTotalMinutes: fields.maxMinutes, autonomy, linearTracking: false, status: "running", cycles: [], memberCount: 0,
      lineup: structuredClone(lineup), steering: [], events: [], outcomes: [] };
    const holder: GoalHolder = { goal };
    assert.equal(createGoalObjective(holder, createdAt, { inputs: criteria, promote, context: { configured, requestId, at: createdAt, pins } }), "built");
    const record = readStoredRecord(holder.objectiveRecord, { kind: "goal", goalId: requestId });
    assert.equal(record.kind, "ready");
    return { goal, objectiveRecord: record.record };
  }

  async function reviewAndDeliver(owner: GoalHolder, stored: Stored) {
    const { run } = stored;
    run.status = "reviewing";
    f.writeRecord("team", run.id, stored);
    const teams = f.openTeam();
    teams.useGoalRecords(goalRecordPort(() => owner, () => assert.fail("The checks cannot change assumptions")));
    const read = async () => f.readRecord<Stored>("team", run.id);
    try {
      teams.start();
      for (const role of ["reviewer", "delivery"] as const) {
        const row = await waitFor(read, item => ["blocked", "ready-for-review"].includes(item.run.status) ||
          item.run.members.some(member => member.role === role && member.status === "running"), 20000);
        if (role === "delivery" && run.headCommit === run.baseCommit) {
          assert.equal(row.run.status, "ready-for-review", row.run.reason);
          assert.equal(row.run.reason, "reviewer-family-required");
          break;
        }
        const member = row.run.members.find(item => item.role === role && item.status === "running");
        assert.ok(member, row.run.reason);
        const head = git(member.cwd, "rev-parse", "HEAD");
        assert.equal(head, run.headCommit);
        f.report(member.sessionId, { requestId: randomUUID(), runId: run.id, memberId: member.memberId, revision: member.revision,
          report: role === "reviewer" ? { kind: "review", verdict: "approved", summary: "Reviewed the checked engine." }
            : { kind: "delivery", headCommit: head, pullRequestUrl: "https://github.com/example/engine/pull/" + run.goal!.cycle,
              mergeCommit: git(member.cwd, "commit-tree", head + "^{tree}", "-p", run.baseCommit, "-m", "Squash the engine change"),
              summary: "Simulated a squash with a matching tree." } });
        f.exitWithoutNativeSession(member.sessionId);
      }
      const done = await waitFor(read, item => item.run.status === "blocked" || item.register?.pass?.state === "done", 20000);
      assert.equal(done.run.status, run.headCommit === run.baseCommit ? "ready-for-review" : "merged", done.run.reason);
      return done;
    } finally { await teams.close(); }
  }

  async function reviewed(owner: Awaited<ReturnType<typeof makeGoal>>, value: number | undefined, profile?: RelayProfile, parent?: Stored) {
    const { goal } = owner, cycle = goal.cycles.length + 1;
    const id = randomUUID(), branch = "infinite/team-engine-" + id.slice(0, 8), createdAt = now();
    const startCommit = parent?.run.deliveryReceipt?.mergeCommit;
    const flags = { mission: false, handoff: false };
    const registered = registerPin({ ...flags, setting: objective?.register });
    const pinned = goalRecordDigest(owner, configured, registered);
    assert.ok("digest" in pinned);
    const context = teamGoalContextSchema.parse({ id: goal.id, revision: goal.revision, cycle, successCriteria: goal.successCriteria,
      nonGoals: goal.nonGoals, evidence: goal.evidence, allowedPaths: goal.allowedPaths, previousWork: formatPreviousWork(goal),
      deadlineAt: goal.deadlineAt, maxMembers: goal.maxMembers - goal.memberCount, ...(parent && { parentRunId: parent.run.id }),
      extendMinutes: 0, ceilingAt: goal.ceilingAt, record: pinned.digest });
    let created: Stored | undefined;
    if (options.delegation) {
      const teams = openTeam();
      try {
        const request = { requestId: id, projectId: project.id, provider: lineup.coordinator.provider,
          title: goal.title + " · " + cycle, objective: goal.objective, parallelism: goal.parallelism };
        const gate = prepareRelay({ ...owner, relay: beginRelay(project.team?.optimizationRelay) }, { request, context, autonomy },
          f.config, teams, () => {}, () => undefined);
        await teams.createForGoal(request, context, lineup, false, autonomy, gate);
        created = await waitFor(async () => f.readRecord<Stored>("team", id), row => row.prepared || row.run.status === "blocked", 20_000);
        assert.ok(created.prepared, created.run.reason);
      } finally { await teams.close(); }
    }
    const prepared = created?.run ?? (parent
      ? await prepareTeamWorkspace(parent.run.workspace, root, id, branch, undefined, undefined, parent.run.headCommit, undefined, startCommit)
      : await prepareTeamWorkspaceFromMirror(source.mirrorPath(project.id), source.status(project.id).mirrorHead!, root, id, branch));
    const { workspace: cwd, baseCommit } = prepared;
    const plan = teamTaskPlanSchema.parse({ id: "engine", title: "Engine", instructions: "Tune the engine", paths: goal.allowedPaths,
      dependsOn: [], criterionRefs: { objectiveVersion: pinned.digest.version, criteria: ["c1"] } });
    async function member(role: TeamMember["role"], modelProfile: TeamModelProfile, base: string): Promise<TeamMember> {
      const memberId = randomUUID(), startedAt = now();
      return { runId: id, memberId, role, modelProfile, provider: modelProfile.provider, revision: 1,
        title: modelProfile.label, baseCommit: base, sessionId: randomUUID(), stopRequestId: randomUUID(), status: "stopped",
        cwd: await prepareMemberWorkspace(cwd, memberId, base), prompt: goal.objective, startedAt, reportedAt: now(), cursor: 1 };
    }
    const manager = await member("project-manager", lineup.coordinator, baseCommit);
    manager.goalCriteriaPlan = { objectiveVersion: pinned.digest.version };
    validateGoalTaskCriterionRefs([plan], manager.goalCriteriaPlan, context.record);
    manager.report = { kind: "plan", summary: "Tune the engine", tasks: [plan] };
    const checker = options.mixed ? await member("intent-checker", lineup.reviewer, baseCommit) : undefined;
    if (checker) {
      checker.report = { kind: "intent-check", summary: "Check the plan.", items: cycle === 1 ? [{
        dimension: "strategy", disposition: "assume", criticality: "plan", why: "Advisory only.",
        assumption: { statement: "Private prior strategy", refutedBy: "Another plan works", test: { kind: "owner" } },
      }] : [] };
      const applied = applyIntentReport(owner.objectiveRecord, checker.report, { runId: id, revision: 1,
        checkerMemberId: checker.memberId, decisionId: randomUUID(), mode: autonomy, goal: true, configured, at: now() });
      assert.equal(applied.added.assumptions.length, cycle === 1 ? 1 : 0);
      owner.objectiveRecord = applied.record;
    }
    const writer = await member("implementer", lineup.implementers[delivery && options.mixed && parent ? 1 : 0]!, baseCommit);
    writer.taskId = plan.id;
    const change = value === undefined ? undefined : commit(writer.cwd, value);
    writer.report = { kind: "result", summary: change ? "Updated the engine" : "Checked the engine without edits" };
    if (change) {
      git(cwd, "fetch", "--no-tags", "--", writer.cwd, change);
      git(cwd, "cherry-pick", change);
    }
    const head = git(cwd, "rev-parse", "HEAD");
    const { changes, changedPaths } = await collectIntegrationData(prepared, writer, change, head, { hasTask: true, at: now() });
    if (change) assert.ok(changes && changedPaths);
    else assert.equal(head, baseCommit);
    const run: TeamRun = created?.run ?? { ...prepared, id, projectId: project.id, provider: lineup.coordinator.provider, lineup, autonomy,
      title: goal.title + " · " + cycle, objective: goal.objective, parallelism: goal.parallelism, parallelismCeiling: 4,
      linearTracking: false, revision: 1, round: 0, status: "verifying", createdAt, updatedAt: now(), goal: context,
      members: [], tasks: [], decisions: [], steering: [], checks: [], events: [],
      intentCheck: intentCheckPin({ ...flags, autonomy, setting: objective?.intentCheck }), ...(registered && { register: "on" }) };
    run.status = "verifying";
    run.headCommit = head;
    run.members.push(manager, writer);
    run.tasks.push({ ...plan, revision: 1, memberId: writer.memberId, status: "integrated", commit: change,
      summary: writer.report.summary, changedPaths });
    run.changes = changes;
    const lineage = parent && parent.run.status !== "merged" ? inheritDeliveryReviewLineage(parent.deliveryReviewLineage, baseCommit) : deliveryReviewLineageAtBase(baseCommit);
    const stored: Stored = created ?? { run, root, fingerprint: digest({ id, goalId: goal.id, cycle }), receipts: {}, prepared: true,
      source: parent ? { path: parent.run.workspace, head: parent.run.headCommit, startCommit } : { path: project.path },
      ...(profile && { relayProfileDigest: relayProfileDigest(profile) }) };
    stored.deliveryReviewLineage = advanceDeliveryReviewLineage(lineage, {
      headBefore: baseCommit, headAfter: head, contributorFamilies: workspaceContributorFamilies(run, writer),
    });
    if (checker) {
      run.members.splice(1, 0, checker);
      stored.intentCheck = { planMemberId: manager.memberId, checkerMemberId: checker.memberId, revision: 1, status: "done", failures: 0 };
    }
    state.execStdout = ({ argv }) => argv.includes("rev-parse") ? head + "\n" : "";
    state.streamOutput = ({ argv }) => argv.includes("measure.mjs")
      ? { stdout: execFileSync(process.execPath, command.args, { cwd, encoding: "utf8" }) } : {};
    const session = await sprites.checks.open({ checkId: randomUUID(), runId: run.id, projectId: run.projectId, commit: head,
      cwd, commands: setup ? [setup, ...configured] : configured, imageSetup, assertPath: () => {}, signal: new AbortController().signal });
    if (setup) {
      const startedAt = now();
      const result = await session.run({ command: setup, phase: "setup", context: "setup" }, 30000);
      assert.equal(result.status, "passed");
      assert.equal(result.exitCode, 0);
      run.checks.push({ command: setup, phase: "setup", startedAt, finishedAt: now(), receiptId: session.receipt.id,
        revision: run.revision, round: run.round, status: result.status, exitCode: result.exitCode, headCommit: head, output: result.output });
    }
    const scanner = metricObserver(), startedAt = now();
    const result = await session.run({ command, context: "verification" }, 30000, scanner.push);
    const finishedAt = now();
    const receipt = await session.close();
    assert.equal(receipt.outcome, "passed", receipt.reason);
    assert.equal(result.status, "passed");
    assert.equal(result.exitCode, 0);
    run.checkReceipts = [{ ...receipt, revision: run.revision, round: run.round }];
    run.checks.push({ command, startedAt, finishedAt, receiptId: receipt.id, revision: run.revision, round: run.round,
      status: result.status, exitCode: result.exitCode, headCommit: head, output: result.output });
    scanner.record(stored, run.checks.at(-1)!);
    stored.checkHead = head;
    if (delivery) {
      run.delivery = structuredClone(delivery);
      const completed = await reviewAndDeliver(owner, stored);
      Object.assign(run, completed.run);
    } else {
      const reviewer = await member("reviewer", lineup.reviewer, head);
      reviewer.report = { kind: "review", verdict: "approved", summary: "Reviewed" };
      run.members.push(reviewer);
      run.review = { verdict: reviewer.report.verdict, summary: reviewer.report.summary, revision: run.revision };
      stored.deliveryReviewApproval = { reviewerMemberId: reviewer.memberId, headCommit: head, revision: run.revision, round: run.round };
      run.status = "ready-for-review";
      run.updatedAt = now();
      const register = new TeamRegister({ holder: () => stored, configured: () => configured, workspace: () => cwd,
        enqueue: async (_, work) => work(), save: () => f.writeRecord("team", run.id, stored), event: () => {}, prefix: () => undefined, now });
      register.goals = goalRecordPort(() => owner, () => assert.fail("This goal has no host-tested assumptions to update"));
      register.markReviewed(stored);
      register.drain();
      await register.idle();
    }
    goal.cycles.push({ teamId: run.id, cycle, goalRevision: context.revision, status: run.status, startedAt: run.createdAt, autonomy,
      finishedAt: now(), baseCommit, headCommit: head, memberCount: run.members.length, workspace: cwd, branch: run.branch, reason: run.reason });
    goal.memberCount += run.members.length;
    goal.updatedAt = now();
    return f.readRecord<Stored>("team", run.id);
  }

  const calibrationOwner = await makeGoal();
  const anchor = delivery ? await reviewed(calibrationOwner, 120) : undefined;
  const first = await reviewed(calibrationOwner, anchor ? undefined : 120, undefined, anchor);
  const second = await reviewed(calibrationOwner, undefined, undefined, first);
  calibrationOwner.goal.status = "ready-for-review";
  f.writeRecord("goal", calibrationOwner.goal.id, { ...calibrationOwner, fingerprint: "calibration", receipts: {} });
  const baseline = first.run.headCommit!;
  assert.equal(second.run.headCommit, baseline);
  git(project.path, "fetch", "--no-tags", "--", first.run.workspace, baseline);
  git(project.path, "merge", "--ff-only", baseline);
  assert.equal((await source.refresh(project.id)).mirrorHead, baseline);
  const pins = await readPins(project.id, command.args);
  const { runner, golden, toolchain } = first.run.checkReceipts![0]!;
  const profile: RelayProfile = { command: commandDigest(command), name: "latency", unit: "ms", evaluator: command.args[0]!, inputs: [command.args[1]!],
    pinDigest: pinDigest([...pins.entries.values()]), environmentDigest: digest({ runner, golden, toolchain }), heldOutApproval: digest("owner approval"),
    calibration: { baseline, teamIds: [first.run.id, second.run.id], frozenAt: now(), tolerance: 2, deterministic: false } };
  const policy = optimizationRelaySchema.parse({ mode: "auto", profile });
  project.team.optimizationRelay = policy;
  const owner = await makeGoal();
  const older = await reviewed(owner, 114, profile);
  const current = await reviewed(owner, 113, profile, older);
  const records = [...(anchor ? [anchor] : []), first, second, older, current];
  const relayPermissions = openTeam()["permissions"];
  const isolation = { config: f.config, sprites, projectContexts, relayPermissions, history: [older, current], projectId: project.id, lineup: owner.goal.lineup };
  const input: RelayEvidenceInput = { goal: owner.goal, objective: owner.objectiveRecord, configured, cycle: 3, requestId: randomUUID(),
    parentRunId: current.run.id, baseCommit: current.run.deliveryReceipt?.mergeCommit ?? current.run.headCommit, policy, setup, delivery,
    permissionHistory: previous => permissionHistory(f.config, project.id, relayPermissions, previous),
    calibrationOwner: id => id === calibrationOwner.goal.id ? calibrationOwner : undefined, lookup: id => records.find(item => item.run.id === id), used: false,
    capabilities: { ...goalRelayIsolation(isolation), pendingPermission: false, repair: false, experiment: false } };
  return { f, openTeam, agent, enroll, sprites, streams, commands, state, projectContexts, source, readPins, owner, profile, calibrationOwner, anchor, first, second, older, current, records, input, isolation };
}
