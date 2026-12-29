import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Prompt } from "@infinite/attention";
import express from "express";
import { z } from "zod";
import { beginRelay } from "../packages/host/src/goal-relay-launch.js";
import { GoalService } from "../packages/host/src/goals.js";
import { permissionAgentConfigSchema, permissionAgentSettings } from "../packages/host/src/permission-agent-config.js";
import { registerPermissionAgentRoutes } from "../packages/host/src/permission-agent-routes.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import {
  auditLegacyPermissionDelegations,
  migrateLegacyPermissionDelegations,
  registerPermissionMigrationRoutes,
} from "../packages/host/src/permission-migration.js";
import { INTERRUPT_CLASSES } from "../packages/host/src/permission-policy.js";
import { ProjectGroupService } from "../packages/host/src/project-groups.js";
import { digest } from "../packages/host/src/team-kernel.js";
import { permissionEvidenceHash } from "../packages/host/src/team-permissions.js";
import type { TeamLineup, TeamPermissions } from "../packages/host/src/team-types.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import type { Config, Role } from "../packages/host/src/types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { relayFixture } from "./helpers/relay-fixture.js";
import { fixture, limitLineup } from "./team-fixture.js";

const actor = { deviceId: "owner-device" };
const permission: TeamPermissions = { mode: "coordinator", scope: "Only read the assigned source files.", maxDecisions: 3 };
const request = () => ({ requestId: randomUUID() });
const retired = permissionAgentConfigSchema.parse({ retireLegacyCoordinator: true });

function migrationFixture(t: TestContext, ids: string[]) {
  const root = mkdtempSync(join(tmpdir(), "permission-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config: Config = {
    stateDir: join(root, "state"), runDir: join(root, "run"), keyFile: join(root, "key"),
    port: 0, origin: "http://127.0.0.1", tokens: [], agents: {}, environment: "cloud", enableDemo: false, maxSessions: 4,
    projects: ids.map(id => ({
      id, name: id.toUpperCase(), path: join(root, "projects", id),
      team: { checks: [], establishChecks: true, permissions: { ...permission } },
    })),
  };
  const key = randomBytes(32);
  const open = () => {
    const groups = new ProjectGroupService(config, key, undefined, { git: () => undefined });
    const delegation = new PermissionDelegationService(config, key, groups);
    return { config, groups, delegation, actor, permissionAgentReady: true };
  };
  const sealed = () => readFileSync(join(config.stateDir, "permission-delegations", "state.sealed"));
  return { ...open(), open, sealed };
}

function failsWith(status: number, code: string) {
  return (error: unknown) => error instanceof TeamError && error.status === status && error.code === code;
}

test("only an explicit boolean enables coordinator retirement", () => {
  assert.equal(permissionAgentSettings({}).retireLegacyCoordinator, false);
  assert.equal(permissionAgentSettings({ permissionAgent: permissionAgentConfigSchema.parse({}) }).retireLegacyCoordinator, false);
  assert.equal(permissionAgentSettings({ permissionAgent: retired }).retireLegacyCoordinator, true);
  assert.equal(permissionAgentConfigSchema.safeParse({ retireLegacyCoordinator: "true" }).success, false);
  assert.equal(permissionAgentConfigSchema.safeParse({ retireLegacyCoordinator: true, extra: true }).success, false);
});

test("the audit counts legacy projects by current workspace membership and agent readiness", t => {
  const f = migrationFixture(t, ["covered", "ready", "out", "plain"]);
  delete f.config.projects[3]!.team!.permissions;
  const group = f.groups.create({ ...request(), name: "Shared", repos: ["covered", "ready"] });
  f.delegation.coverProject("covered", request(), actor);
  f.delegation.optOut("out", request(), actor);
  const audit = auditLegacyPermissionDelegations(f);
  assert.deepEqual(audit, {
    retired: false, permissionAgentReady: true, totalLegacyProjects: 3, migratedCount: 1, readyToMigrateCount: 1,
    optedOutCount: 1, blockedCount: 0, readyForCutover: false,
    projects: [
      { projectId: "covered", projectName: "COVERED", workspaceId: group.id, workspaceName: "Shared", covered: true, optedOut: false, status: "migrated" },
      { projectId: "ready", projectName: "READY", workspaceId: group.id, workspaceName: "Shared", covered: false, optedOut: false, status: "ready-to-migrate" },
      { projectId: "out", projectName: "OUT", workspaceId: "out", workspaceName: "OUT", covered: false, optedOut: true, status: "opted-out" },
    ],
  });
  f.config.permissionAgent = retired;
  const paused = auditLegacyPermissionDelegations({ ...f, permissionAgentReady: false });
  assert.equal(paused.retired, true);
  assert.deepEqual(paused.projects.map(project => project.status), ["migrated", "agent-not-ready", "opted-out"]);
  assert.equal(paused.blockedCount, 1);
  assert.equal(paused.readyToMigrateCount, 0);
  assert.equal(paused.readyForCutover, false);
  const offline = auditLegacyPermissionDelegations({ ...f, delegation: undefined });
  assert.equal(offline.blockedCount, 3);
  assert.ok(offline.projects.every(project => project.status === "unavailable" && project.workspaceId === undefined));
  assert.equal(offline.readyForCutover, false);
  const missing = auditLegacyPermissionDelegations({
    ...f, config: { projects: [...f.config.projects, { ...f.config.projects[0]!, id: "missing" }] },
  });
  assert.equal(missing.projects.at(-1)?.status, "unavailable");
  assert.equal(missing.blockedCount, 1);
});

test("migration validates the request, readiness and the entire selection before granting authority", t => {
  const f = migrationFixture(t, ["first", "second"]);
  const input = { ...f, ...request() };
  assert.throws(() => migrateLegacyPermissionDelegations({ ...input, requestId: "invalid" }), z.ZodError);
  assert.throws(() => migrateLegacyPermissionDelegations({ ...input, permissionAgentReady: false }), failsWith(409, "permission-agent-not-ready"));
  assert.throws(() => migrateLegacyPermissionDelegations({ ...input, projectIds: ["first", "absent"] }), failsWith(404, "unknown-project"));
  assert.deepEqual(migrateLegacyPermissionDelegations({ ...input, projectIds: [] }).migratedProjectIds, []);
  assert.equal(auditLegacyPermissionDelegations(f).migratedCount, 0);
  const selected = migrateLegacyPermissionDelegations({ ...f, ...request(), projectIds: ["second", "second"] });
  assert.deepEqual(selected.migratedProjectIds, ["second"]);
  assert.equal(selected.audit.readyForCutover, false);
  assert.equal(f.delegation.coverage("first").covered, false);
});

test("migration seals one grant per workspace, preserves opt-outs and replays without a second write", t => {
  const f = migrationFixture(t, ["alpha", "beta", "gamma", "covered", "out", "plain"]);
  delete f.config.projects[5]!.team;
  const shared = f.groups.create({ ...request(), name: "Shared", repos: ["alpha", "beta"] });
  f.delegation.delegate("covered", { ...request(), direction: "Read the guide only." }, actor);
  const original = f.delegation.coverage("covered");
  f.delegation.optOut("out", request(), actor);
  const input = { ...f, ...request() };
  const result = migrateLegacyPermissionDelegations(input);
  assert.equal(result.requestId, input.requestId);
  assert.deepEqual(result.migratedWorkspaceIds, [shared.id, "gamma"]);
  assert.deepEqual(result.migratedProjectIds, ["alpha", "beta", "gamma"]);
  assert.deepEqual(result.alreadyCoveredIds, ["covered"]);
  assert.deepEqual(result.skippedOptOutIds, ["out"]);
  assert.equal(result.audit.readyForCutover, true);
  assert.equal(result.audit.retired, false);
  assert.equal(result.audit.migratedCount, 4);
  assert.deepEqual(f.delegation.coverage("covered"), original);
  assert.deepEqual(f.delegation.coverage("out"), { covered: false, projectId: "out", reason: "opt-out" });
  assert.equal(f.delegation.coverage("plain").covered, false);
  const saved = f.sealed();
  const retry = migrateLegacyPermissionDelegations(input);
  assert.deepEqual(retry, result);
  assert.throws(() => migrateLegacyPermissionDelegations({ ...input, replaceOptOuts: true }), failsWith(409, "request-conflict"));
  assert.throws(() => migrateLegacyPermissionDelegations({ ...input, actor: { deviceId: "other-owner" } }), failsWith(409, "request-conflict"));
  assert.deepEqual(f.sealed(), saved);

  const restarted = f.open();
  assert.deepEqual(auditLegacyPermissionDelegations(restarted), result.audit);
  assert.deepEqual(migrateLegacyPermissionDelegations({ ...restarted, requestId: input.requestId }).audit, result.audit);
  assert.deepEqual(f.sealed(), saved);
  assert.equal(auditLegacyPermissionDelegations({ ...restarted, permissionAgentReady: false }).readyForCutover, false);
  for (const id of result.migratedProjectIds) {
    const grant = restarted.delegation.coverage(id);
    assert.ok(grant.covered);
    assert.equal(grant.coverage.act, "delegate");
    assert.equal(grant.coverage.by, actor.deviceId);
    assert.equal(grant.coverage.direction, permission.scope);
    assert.deepEqual(grant.interruptClasses, [...INTERRUPT_CLASSES]);
  }
  const replaced = migrateLegacyPermissionDelegations({ ...restarted, ...request(), replaceOptOuts: true });
  assert.deepEqual(replaced.migratedProjectIds, ["out"]);
  assert.deepEqual(replaced.skippedOptOutIds, []);
  assert.equal(replaced.audit.optedOutCount, 0);
  assert.equal(restarted.delegation.coverage("out").covered, true);
});

test("an old migration receipt cannot undo a later revocation or claim that coverage was restored", t => {
  const f = migrationFixture(t, ["project"]);
  const body = request();
  migrateLegacyPermissionDelegations({ ...f, ...body });
  f.delegation.revoke("project", request(), actor);
  const revoked = f.sealed();
  const retry = migrateLegacyPermissionDelegations({ ...f.open(), ...body });
  assert.deepEqual(retry.migratedProjectIds, []);
  assert.deepEqual(retry.migratedWorkspaceIds, []);
  assert.equal(retry.audit.readyForCutover, false);
  assert.deepEqual(f.sealed(), revoked);
});

test("a retry cannot add a workspace that was already delegated or a project that moved", t => {
  const f = migrationFixture(t, ["covered", "ready"]);
  f.delegation.coverProject("covered", request(), actor);
  const input = { ...f, ...request() };
  assert.deepEqual(migrateLegacyPermissionDelegations(input).migratedProjectIds, ["ready"]);
  f.delegation.revoke("covered", request(), actor);
  f.groups.create({ ...request(), name: "New group", repos: ["ready"] });
  const saved = f.sealed();
  const retry = migrateLegacyPermissionDelegations(input);
  assert.deepEqual(retry.migratedProjectIds, []);
  assert.equal(retry.audit.readyToMigrateCount, 2);
  assert.deepEqual(f.sealed(), saved);
});

test("a partial workspace keeps its existing grant and its unselected siblings unchanged", t => {
  const f = migrationFixture(t, ["first", "second"]);
  f.groups.create({ ...request(), name: "Shared", repos: ["first", "second"] });
  const subset = migrateLegacyPermissionDelegations({ ...f, ...request(), projectIds: ["first"] });
  assert.equal(subset.audit.migratedCount, 0);
  const original = f.delegation.coverProject("first", request(), { deviceId: "original-owner" });
  const saved = f.sealed();
  const result = migrateLegacyPermissionDelegations({ ...f, ...request() });
  assert.deepEqual(result.alreadyCoveredIds, ["first"]);
  assert.deepEqual(result.migratedProjectIds, []);
  assert.equal(result.audit.readyForCutover, false);
  assert.deepEqual(f.delegation.coverage("first"), original);
  assert.deepEqual(f.sealed(), saved);
});

test("different project scopes stay attributed and an overlong direction fails before the first grant", t => {
  const f = migrationFixture(t, ["alpha", "beta", "gamma"]);
  f.groups.create({ ...request(), name: "Shared", repos: ["beta", "gamma"] });
  const gamma = f.config.projects[2]!.team!.permissions!;
  gamma.scope = "x".repeat(4000);
  assert.throws(() => migrateLegacyPermissionDelegations({ ...f, ...request() }), failsWith(409, "permission-delegation-direction-conflict"));
  assert.equal(f.delegation.coverage("alpha").covered, false);
  gamma.scope = "Only inspect the documentation.";
  const result = migrateLegacyPermissionDelegations({ ...f, ...request() });
  assert.equal(result.audit.readyForCutover, true);
  const beta = f.delegation.coverage("beta");
  assert.ok(beta.covered);
  assert.equal(beta.coverage.direction, `Project beta\n${permission.scope}\n\nProject gamma\n${gamma.scope}`);
});

test("workspace migration cannot override an unselected opt-out or grant an unrelated project", t => {
  const f = migrationFixture(t, ["first", "second", "third", "plain"]);
  delete f.config.projects[3]!.team;
  f.groups.create({ ...request(), name: "Pair", repos: ["first", "second"] });
  f.groups.create({ ...request(), name: "Mixed", repos: ["third", "plain"] });
  f.delegation.optOut("second", request(), actor);
  const initial = f.sealed();
  const skipped = migrateLegacyPermissionDelegations({ ...f, ...request() });
  assert.deepEqual(skipped.skippedOptOutIds, ["second"]);
  assert.deepEqual(skipped.migratedProjectIds, []);
  assert.equal(skipped.audit.readyForCutover, false);
  const partial = migrateLegacyPermissionDelegations({ ...f, ...request(), projectIds: ["first"], replaceOptOuts: true });
  assert.deepEqual(partial.migratedWorkspaceIds, []);
  assert.deepEqual(f.sealed(), initial);
  const full = migrateLegacyPermissionDelegations({ ...f, ...request(), replaceOptOuts: true });
  assert.deepEqual(full.migratedProjectIds, ["first", "second"]);
  assert.equal(full.audit.readyForCutover, false);
  assert.equal(f.delegation.coverage("plain").covered, false);
});

const lineup: TeamLineup = {
  ...limitLineup,
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
};

test("TeamCreator pins legacy permissions only on runs created before retirement", async () => {
  const permissionAgent = permissionAgentConfigSchema.parse({ retireLegacyCoordinator: false });
  const f = await fixture("permissions", lineup, { permissionAgent }, { noServer: true });
  try {
    const teams = await f.openTeamService({ start: false });
    const singleProvider = { ...f.create(), provider: "demo" as const, useConfiguredLineup: false };
    await assert.rejects(teams.create(singleProvider), failsWith(409, "permission-lineup-required"));
    const requestWithLineup = f.create();
    const legacy = await teams.create(requestWithLineup);
    assert.ok(legacy.permissions);
    assert.deepEqual(legacy.permissions, f.host.config.projects[0]!.team!.permissions);
    assert.deepEqual(legacy.permissionDecisions, []);

    f.host.config.permissionAgent = retired;
    delete f.host.config.teams!.lineup;
    const fresh = await teams.create(singleProvider);
    assert.equal(fresh.lineup, undefined);
    assert.ok(!Object.hasOwn(fresh, "permissions"));
    assert.ok(!Object.hasOwn(fresh, "permissionDecisions"));
    const replay = await teams.create(requestWithLineup);
    assert.deepEqual(replay.permissions, legacy.permissions);
    assert.deepEqual(replay.permissionDecisions, []);
  } finally { await f.close(); }
});

test("a goal retains its previous work when a clean handoff requires the retired policy", { timeout: 120_000 }, async t => {
  const { f, openTeam, owner } = await relayFixture(t, { delegation: "coordinator" });
  const relay = beginRelay(f.config.projects[0]!.team!.optimizationRelay);
  f.writeRecord("goal", owner.goal.id, { ...owner, fingerprint: "fixture", receipts: {}, relay });
  f.config.permissionAgent = retired;
  const teams = openTeam();
  const goals = new GoalService(f.config, f.key, teams);
  try {
    goals.start();
    const goal = await waitFor(async () => goals.get(owner.goal.id), state => Boolean(state.activeTeamId) || state.status !== "running", 20_000);
    assert.ok(goal.activeTeamId, goal.reason);
    const team = teams.get(goal.activeTeamId);
    assert.equal(team.permissions, undefined);
    assert.equal(team.relayApplied, undefined);
    assert.equal(team.goal?.previousWork.length, 2);
    const status = goals.relayStatus(goal.id);
    assert.ok("recent" in status && status.recent);
    assert.equal(status.recent.at(-1)?.proposed, "clean");
    assert.equal(status.recent.at(-1)?.effective, "ordinary");
  } finally {
    await goals.close();
    await teams.close();
  }
});

function reviewFixture(t: TestContext) {
  const f = schedulerFixture();
  t.after(() => f.close());
  f.run.permissions = permission;
  f.run.lineup = lineup;
  f.run.headCommit = f.run.baseCommit;
  f.config.agents.claude = { command: "claude", args: [] };
  const prompt: Prompt = {
    id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
    title: "Would you like to run the following command?", detail: "Environment: local\n$ git status",
    options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }],
  };
  f.state.attention.state = "needs-you";
  f.state.attention.prompt = prompt;
  f.writeTeam();
  const teams = f.openTeam();
  const stored = teams["record"](f.run.id);
  return { f, teams, stored, target: stored.run.members[0]!, prompt };
}

test("retired TeamPermissionReview refuses fresh work and settles recovery without launching a coordinator", async t => {
  const { f, teams, stored, target, prompt } = reviewFixture(t);
  f.config.permissionAgent = retired;
  const review = teams["permissions"];
  assert.equal(await review.maybeStartPermissionReview(stored, target), false);
  assert.equal(stored.run.permissionDecisions, undefined);
  const recovery = {
    id: randomUUID(), revision: target.revision, targetMemberId: target.memberId, targetSessionId: target.sessionId,
    promptId: prompt.id, promptHash: prompt.hash!, targetCwd: target.cwd, evidenceHash: permissionEvidenceHash(prompt),
    policyHash: digest(permission), status: "diagnosing" as const, rounds: 0, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  stored.run.permissionRecovery = { requests: [recovery], steps: [], outcomes: [] };
  f.state.attention.prompt = { ...prompt, id: 2, hash: "b".repeat(64) };
  assert.equal(await review.maybeStartPermissionReview(stored, target), false);
  assert.equal(recovery.status, "diagnosing");
  f.state.attention.prompt = prompt;
  assert.equal(await review.maybeStartPermissionReview(stored, target), false);
  assert.equal(stored.run.permissionRecovery.outcomes[0]?.status, "interrupted");
  assert.equal(stored.run.permissionDecisions, undefined);
  assert.equal(stored.pending, undefined);
  assert.equal(stored.run.members.length, 1);
  assert.equal(f.permissionAnswers(), 0);
});

test("retirement during evidence collection stops the pending assignment before launch", async t => {
  const { f, teams, stored, target } = reviewFixture(t);
  const started = teams["permissions"].maybeStartPermissionReview(stored, target, f.state);
  assert.equal(stored.run.permissionDecisions?.[0]?.status, "pending");
  f.config.permissionAgent = retired;
  assert.equal(await started, false);
  assert.equal(stored.run.permissionDecisions?.[0]?.status, "escalated");
  assert.equal(stored.run.members.length, 1);
  assert.equal(stored.pending, undefined);
  assert.equal(f.permissionAnswers(), 0);
});

test("a coordinator already reviewing at retirement can return its decision", async t => {
  const { f, teams, stored, target } = reviewFixture(t);
  assert.equal(await teams["permissions"].maybeStartPermissionReview(stored, target), true);
  teams.start();
  const active = await waitFor(async () => teams.get(f.run.id), run =>
    run.permissionDecisions?.[0]?.status === "reviewing" &&
    run.members.some(member => member.role === "permission-coordinator" && member.status === "running"));
  const member = active.members.find(item => item.role === "permission-coordinator")!;
  const decision = active.permissionDecisions![0]!;
  f.config.permissionAgent = retired;
  f.report(member.sessionId, {
    ...request(), runId: active.id, memberId: member.memberId, revision: member.revision,
    report: { kind: "permission-decision", decisionId: decision.id, verdict: "escalate", summary: "The owner must review this request." },
  });
  const settled = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "escalated");
  assert.equal(settled.permissionDecisions?.[0]?.verdict, "escalate");
  assert.equal(settled.permissionDecisions?.length, 1);
  assert.equal(f.permissionAnswers(), 0);
  await teams.close();
});

async function migrationApi(t: TestContext, config: Config, delegation?: PermissionDelegationService) {
  const app = express();
  let ready = true;
  const requireRole: Parameters<typeof registerPermissionMigrationRoutes>[1]["requireRole"] = roles => (req, res, next) => {
    const role = req.get("x-role");
    if (!roles.some(allowed => allowed === role)) return res.sendStatus(403);
    res.locals.deviceId = actor.deviceId;
    next();
  };
  const migration = { requireRole, config, delegation, permissionAgentReady: () => ready };
  if (delegation) registerPermissionAgentRoutes(app, { requireRole, jobs: undefined, migration });
  else registerPermissionMigrationRoutes(app, migration);
  app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (error instanceof TeamError) return res.status(error.status).json({ code: error.code });
    if (error instanceof z.ZodError) return res.status(400).json({ error: "Invalid request." });
    next(error);
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api/permissions/legacy-migration`;
  const call = (role: Role, body?: unknown) => fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-role": role, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { call, setReady(value: boolean) { ready = value; } };
}

test("the optional migration routes enforce owner access, strict input and live readiness over HTTP", async t => {
  const f = migrationFixture(t, ["project"]);
  const api = await migrationApi(t, f.config, f.delegation);
  const body = request();
  for (const role of ["viewer", "controller"] as const) {
    assert.equal((await api.call(role)).status, 403);
    assert.equal((await api.call(role, body)).status, 403);
  }
  const initial = await api.call("owner");
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), auditLegacyPermissionDelegations(f));
  for (const invalid of [
    { requestId: "bad" }, { ...body, deviceId: "other" }, { ...body, projectIds: [""] },
    { ...body, projectIds: Array(129).fill("project") }, { ...body, replaceOptOuts: "true" },
  ]) assert.equal((await api.call("owner", invalid)).status, 400);
  api.setReady(false);
  assert.equal((await api.call("owner", body)).status, 409);
  assert.equal(f.delegation.coverage("project").covered, false);
  api.setReady(true);
  const migrated = await api.call("owner", body);
  assert.equal(migrated.status, 200);
  const result = await migrated.json() as ReturnType<typeof migrateLegacyPermissionDelegations>;
  assert.deepEqual(result.migratedProjectIds, ["project"]);
  assert.equal(result.audit.readyForCutover, true);
  const grant = f.delegation.coverage("project");
  assert.ok(grant.covered);
  assert.equal(grant.coverage.by, actor.deviceId);
  const saved = f.sealed();
  const replay = await api.call("owner", body);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), result);
  assert.deepEqual(f.sealed(), saved);
  assert.deepEqual(await (await api.call("owner")).json(), result.audit);
});

test("without delegation the owner can audit unavailable projects but cannot POST a migration", async t => {
  const f = migrationFixture(t, ["project"]);
  const api = await migrationApi(t, f.config);
  const response = await api.call("owner");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), auditLegacyPermissionDelegations({ ...f, delegation: undefined }));
  assert.equal((await api.call("owner", request())).status, 503);
});
