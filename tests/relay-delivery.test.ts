import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { assertReviewedDelivery } from "../packages/host/src/delivery-review.js";
import { relayPlacement, relayReadiness } from "../packages/host/src/goal-relay-placement.js";
import { startHookServer } from "../packages/host/src/hooks.js";
import { Manager } from "../packages/host/src/manager.js";
import { HeadlessPermissionChannel } from "../packages/host/src/permission-headless.js";
import { deliveryAttempt, RelayDelivery } from "../packages/host/src/relay-delivery.js";
import { relayPublisher, relayPublisherReady } from "../packages/host/src/relay-publisher.js";
import { SPRITE_WORK, spriteLaunchSpecSchema } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_MEMBER_ROLES, SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { SpritesService } from "../packages/host/src/sprites/service.js";
import { TeamConsumer, type ConsumerHost } from "../packages/host/src/team-consumer.js";
import { deliveryPromptStale, teamContext } from "../packages/host/src/team-prompts.js";
import { TeamPublisher } from "../packages/host/src/team-publisher.js";
import { requestPublication } from "../packages/host/src/team-report-client.js";
import { publishTeamHead } from "../packages/host/src/team-workspace.js";
import type { TeamLineup, TeamMember, TeamReport } from "../packages/host/src/team-types.js";
import type { Stored, TeamServiceOptions } from "../packages/host/src/teams.js";
import { createTeamReportRoute } from "../packages/host/src/worker-team-report.js";
import { relayPublisherFixture } from "./fixtures/relay-publisher.js";
import { git, commit } from "./fixtures/sprite-collect.js";
import { launcherFixture, projectId } from "./fixtures/sprite-launcher.js";

const reviewer = { id: "review", label: "Reviewer", model: "gpt-6.3-astra", effort: "xhigh", provider: "codex", tier: "strong" } as const;
const author = { id: "worker", label: "Worker", model: "claude-sonnet", effort: "high", provider: "claude", tier: "strong" } as const;
const lineup: TeamLineup = { coordinator: author, implementers: [author], integrator: author, reviewer };
const at = "2026-01-01T00:00:00.000Z";

async function reviewed(t: TestContext) {
  const { f, hostConfig: config, stored, member: approved, slots, sprites, relayPermissions, launcher, state } =
    await launcherFixture(t, undefined, { prepare: true });
  const { run } = stored, { workspace, baseCommit } = run;
  assert.ok(stored.root);
  const mirror = join(stored.root, "mirror");
  git(workspace, "clone", "--no-local", workspace, mirror);
  writeFileSync(join(workspace, "tracked"), "checked");
  const headCommit = commit(workspace);
  git(workspace, "clone", "--no-local", workspace, approved.cwd);
  writeFileSync(join(mirror, "tracked"), "checked");
  git(mirror, "add", "-A");
  git(mirror, "commit", "-qm", "squash");
  const mergeCommit = git(mirror, "rev-parse", "HEAD");
  const id = randomUUID(), branch = "infinite/team-example-" + id.slice(0, 8);
  const proxy = await relayPublisherFixture(t, { branch, headCommit, baseCommit, mergeCommit });
  const { delivery } = proxy.scope;
  const source = { mode: "github", repository: delivery.repository, baseBranch: delivery.baseBranch } as const;
  config.autonomy = proxy.config.autonomy;
  config.teams = { lineup, workspaceDir: stored.root, commandPrefix: { command: "env", args: [] } };
  config.agents = { ...config.agents, codex: { command: "/usr/bin/sudo", args: ["-n", "-H", "-u", "agent", "--", "/usr/local/libexec/infinite/codex"] } };
  const project = config.projects[0];
  project.source = source;
  project.team = { checks: [{ command: "node", args: ["verify.js"] }], delivery, objective: { intentCheck: "on" } };
  slots.projectContexts.setContext(projectId, "", 1);
  sprites.config.members = { projects: [projectId], roles: [...SPRITE_MEMBER_ROLES, "delivery", "intent-checker"] };
  sprites.config.codexReviewer = { binarySha256: "c".repeat(64), accountSha256: "d".repeat(64) };
  const switches = { reviewer: true, budget: true, save: true };
  const service = Object.assign(sprites, { codex: { ready: () => switches.reviewer }, workerBootstrap: SpritesService.prototype.workerBootstrap });
  const input = { config, sprites: service, relayPermissions, projectId, projectContexts: slots.projectContexts, lineup };
  Object.assign(approved, { runId: id, baseCommit: headCommit, role: "reviewer", memberId: randomUUID(), sessionId: randomUUID(),
    sprite: { cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH, name: "reviewer" }, provider: reviewer.provider, modelProfile: reviewer });
  Object.assign(run, { id, branch, headCommit, lineup, relayApplied: true, delivery: { ...delivery }, status: "reviewing",
    round: 0, steering: [], intentCheck: "on", goal: { id: randomUUID(), parentRunId: randomUUID(), cycle: 3, revision: 1,
      successCriteria: "Meet the bound", allowedPaths: ["src"], evidence: [], nonGoals: [], previousWork: [] } });
  Object.assign(stored, { prepared: true, checkHead: headCommit, deliveryReviewLineage: { headCommit, families: ["claude"], unknown: false } });
  const records = new Map([[id, stored]]);
  const status = () => ({ ...source, mirrorHead: mergeCommit });
  const options: TeamServiceOptions = { sprites: service as unknown as TeamServiceOptions["sprites"],
    source: { isGithub: () => true, mirrorPath: () => mirror, status, refresh: async () => status() } };
  const saves: Stored["deliveryAttempt"][] = [];
  const manager = new Manager(config, f.key, undefined, { sprites: options.sprites, projectContexts: slots.projectContexts });
  manager["startWorker"] = async ({ sprite, github }) => { assert.ok(sprite); assert.equal(github, undefined); };
  manager.state = async () => ({ status: "running", seq: 0, screen: "", attention: initialAttention(at, false) });
  const host = Object.assign(launcher["host"], { records, options, manager,
    assertDelivery: (value: Stored) => assertReviewedDelivery(value.run, value.checkHead, project.team?.delivery),
    enqueue: async <T>(_id: string, work: () => T | Promise<T>) => work(), retentionNow: () => at,
    assertBudget: () => assert.ok(switches.budget), save: (value: Stored) => {
      if (!switches.save) throw new Error("write failed");
      saves.push(structuredClone(value.deliveryAttempt));
    } });
  const open = async () => {
    const broker = new RelayDelivery(host,
      (config, scope, action, current, signal) => relayPublisher(config, scope, action, current, signal, proxy.owner),
      (config, signal) => relayPublisherReady(config, signal, proxy.owner));
    t.after(() => broker.close());
    await broker.open();
    return broker;
  };
  assert.ok(relayReadiness(input).roleBlockers?.delivery?.includes("publisher-unavailable"));
  const broker = await open();
  assert.deepEqual(relayReadiness(input), { ready: true, reasons: [] });
  stored.relayIsolationDigest = relayPlacement(input).isolationDigest;
  const publisher = new TeamPublisher({ ...host, relayDelivery: broker });
  host.publicationGate = publisher.publicationGate.bind(publisher);
  host.publishHeadsEnabled = publisher.publishHeadsEnabled.bind(publisher);
  const consume = async (member: TeamMember, report: TeamReport, relayDelivery = broker) => {
    const consumer = new TeamConsumer({ ...host, relayDelivery, captureApproved() {} } as unknown as ConsumerHost);
    member.status = "stopped";
    member.report = report;
    const prior = state.operation;
    consumer.consume(stored, member);
    assert.notEqual(state.operation, prior);
    await state.operation;
  };
  await consume(approved, { kind: "review", verdict: "approved", summary: "Checked." });
  const report: TeamReport = { kind: "delivery", headCommit, mergeCommit,
    pullRequestUrl: `https://github.com/${source.repository}/pull/12`, summary: "Host confirmed." };
  return { host, stored, approved, proxy, run, broker, saves, open, report, switches, mirror, input, launcher, state, streams: f.streams, publisher, consume };
}

async function fixture(t: TestContext) {
  const result = await reviewed(t);
  const { run, stored, launcher, state, host: { manager }, broker } = result;
  const channel = new HeadlessPermissionChannel({ key: manager.key, target: manager.socketTarget, sessions: manager,
    services: {}, publication: (session, action) => broker.request(session, action) });
  manager.useHeadlessChannel(channel);
  run.publication = { repository: run.delivery!.repository, branch: run.branch, commit: run.headCommit!, publishedAt: at };
  launcher.prepareMember(stored, "delivery");
  await state.operation;
  const member = run.members.find(item => item.role === "delivery");
  assert.ok(member);
  await launcher.launch(stored, member);
  assert.equal(member.status, "running", run.reason);
  const { session } = manager.meta(member.sessionId);
  return { ...result, member, session, channel };
}

test("the isolated publisher requires a separate report and retains the verified squash from the project mirror", async t => {
  const f = await fixture(t);
  const { run, stored, broker, member, session, proxy, report, saves, channel, host: { manager } } = f;
  assert.deepEqual(stored.deliveryReviewApproval, { reviewerMemberId: f.approved.memberId, headCommit: report.headCommit, revision: 1, round: 0 });
  assert.equal(saves.at(-1)?.relay?.step.phase, "initial");
  assert.ok(member.sprite?.name);
  const file = f.streams.find(({ command }) => command.argv.at(-1)?.endsWith("/launch.json"));
  assert.ok(file);
  const { argv, env, hookToken } = spriteLaunchSpecSchema.parse(JSON.parse(file.bytes.toString()));
  assert.deepEqual(JSON.parse(env.INFINITE_TEAM_ASSIGNMENT!), session.team);
  assert.equal(argv[0], "claude");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.equal(argv[argv.indexOf("--tools") + 1], "Read,Glob,Grep");
  const mcp = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]).mcpServers.infinite_team;
  assert.equal(mcp.env.INFINITE_RELAY_PUBLICATION, "1");
  assert.equal(mcp.env.INFINITE_TEAM_ENTRY_TOOLS, undefined);
  assert.match(member.prompt, /mcp__infinite_team__publication/);
  assert.doesNotMatch(member.prompt, /git push|gh pr|delivery-repair|delivery-reconciliation|--match-head-commit/);
  assert.equal(deliveryPromptStale(run, member), false);
  assert.equal(teamContext(run, undefined, undefined, "reviewer").authority.delivery, undefined);
  assert.deepEqual(teamContext(run, undefined, undefined, "delivery").authority.delivery, run.delivery);
  await assert.rejects(broker.request(session, "create"));
  await channel.listen();
  t.after(() => channel.close());
  const route = createTeamReportRoute({ session, runDir: manager.config.runDir, socketDir: manager.socketDir }, manager.key, {
    running: () => member.status === "running", receipt: () => undefined, readRefusal: () => undefined,
    record() { assert.fail("Inspection recorded a team report"); },
  });
  const hook = await startHookServer({ token: hookToken, onError() {}, onPayload(path, body) {
    assert.equal(path, "team-report");
    return route(body);
  } });
  t.after(() => hook.close());
  const inspection = await requestPublication("inspect", { ...env, INFINITE_HOOK_TOKEN: hookToken, INFINITE_HOOK_URL: hook.url });
  assert.deepEqual(inspection, { state: "absent", baseHeadCommit: run.baseCommit, headCommit: report.headCommit });
  const opening = broker.request(session, "create");
  assert.equal(saves.at(-1)?.relay?.step.phase, "creating");
  await assert.rejects(broker.request(session, "create"));
  assert.equal((await opening).state, "open");
  const merging = broker.request(session, "merge");
  assert.equal(saves.at(-1)?.relay?.step.phase, "merging");
  assert.equal((await merging).state, "merged");
  assert.equal(run.status, "delivering");
  assert.equal(run.deliveryReceipt, undefined);
  assert.deepEqual(proxy.writes.map(write => write.method), ["POST", "PUT"]);
  const before = proxy.remote.reads;
  assert.throws(() => git(member.cwd, "cat-file", "-t", report.mergeCommit));
  await f.consume(member, report);
  assert.ok(proxy.remote.reads > before);
  assert.equal(stored.deliveryAttempt, undefined);
  assert.equal(run.status, "merged");
  assert.equal(git(run.workspace, "rev-parse", "refs/infinite/delivery"), report.mergeCommit);
  assert.equal(git(run.workspace, "rev-parse", "HEAD"), report.headCommit);
});

test("a lost merge reply survives reload and only a fresh observation can reconcile it", async t => {
  const f = await fixture(t);
  const { session, broker, proxy, stored, open, saves, report } = f;
  await broker.request(session, "inspect");
  await broker.request(session, "create");
  proxy.state.loseReply = true;
  await assert.rejects(broker.request(session, "merge"));
  broker.close();
  stored.deliveryAttempt = structuredClone(saves.at(-1));
  const resumed = await open();
  await assert.rejects(resumed.request(session, "merge"));
  await assert.rejects(resumed.confirm(stored, f.member, report, new AbortController().signal));
  assert.equal((await resumed.request(session, "inspect")).state, "merged");
  assert.equal(proxy.writes.length, 2);
  await assert.rejects(f.consume(f.member, { ...report, mergeCommit: report.headCommit }, resumed));
  assert.equal(f.run.deliveryReceipt, undefined);
  proxy.remote.merged.tree.oid = "e".repeat(40);
  await assert.rejects(f.consume(f.member, report, resumed));
  assert.equal(f.run.deliveryReceipt, undefined);
});

test("the host keeps the write fence if a create response is lost and will not adopt an unconfirmed PR", async t => {
  const { session, broker, proxy, stored, switches, run, member } = await fixture(t);
  await broker.request(session, "inspect");
  switches.save = false;
  await assert.rejects(broker.request(session, "create"), /write failed/);
  assert.equal(proxy.writes.length, 0);
  switches.save = true;
  proxy.state.loseReply = true;
  await assert.rejects(broker.request(session, "create"));
  stored.deliveryAttempt = deliveryAttempt(run, member, structuredClone(stored.deliveryAttempt));
  assert.equal(stored.deliveryAttempt.relay!.step.phase, "creating");
  for (const action of ["inspect", "create", "merge"] as const) await assert.rejects(broker.request(session, action));
  assert.equal(proxy.writes.length, 1);
  assert.throws(() => deliveryAttempt(run, { ...member, sessionId: randomUUID() }, stored.deliveryAttempt));
  assert.throws(() => deliveryAttempt(run, member, { ...stored.deliveryAttempt!, relay: undefined }));
});

test("independent review and current host authority fence every remote operation", async t => {
  const { session, approved, proxy, stored, broker, run, input, host, switches } = await fixture(t);
  for (const changed of [{ id: randomUUID() }, { projectId: "other" }, { runtime: undefined },
    { teamModelProfile: reviewer }, { team: { ...session.team!, revision: 2 } }]) {
    await assert.rejects(broker.request({ ...session, ...changed }, "inspect"));
  }
  for (const hold of [() => { switches.budget = false; return () => { switches.budget = true; }; },
    () => { approved.permissionBlocked = { code: "locked", at }; return () => { delete approved.permissionBlocked; }; },
    () => { stored.halt = "pause"; return () => { delete stored.halt; }; },
    () => { switches.reviewer = false; return () => { switches.reviewer = true; }; },
    () => { stored.deliveryReviewApproval!.headCommit = run.baseCommit; return () => { stored.deliveryReviewApproval!.headCommit = run.headCommit!; }; },
    () => { stored.deliveryReviewLineage!.families.push("gpt"); return () => { stored.deliveryReviewLineage!.families.pop(); }; },
    () => { approved.status = "running"; return () => { approved.status = "stopped"; }; },
    () => { host.config.teams!.publishHeads = false; return () => { delete host.config.teams!.publishHeads; }; },
    () => { host.config.source = { remoteOverrides: { [projectId]: "private" } }; return () => { delete host.config.source; }; }]) {
    const release = hold();
    await assert.rejects(broker.request(session, "inspect"));
    release();
  }
  assert.equal(proxy.remote.reads, 0);
  await broker.request(session, "inspect");
  proxy.remote.onRead = () => { host.config.projects[0].team!.delivery!.baseBranch = "changed"; };
  await assert.rejects(broker.request(session, "create"));
  assert.equal(proxy.writes.length, 0);
  assert.ok(relayReadiness(input).roleBlockers?.delivery?.includes("source-mismatch"));
  assert.equal(run.status, "delivering");
});

test("only confirmed permissions on the active assignment let the host publish reviewed work", async t => {
  const { input, stored, run, session, member, broker, proxy } = await fixture(t);
  assert.equal(broker.requiresReceipt(session), true);
  assert.equal(broker.requiresReceipt({ ...session, id: randomUUID() }), false);
  const pin = "e".repeat(64);
  let clear = false;
  Object.assign(input.relayPermissions, {
    relayAuthorityRequired: () => true,
    relayAuthority: (_project: string, prior: string[] = []) => prior.length ? undefined : pin,
    relayPublicationClear: (project: string, id: string) => project === run.projectId && id === run.id && clear,
  });
  stored.relayAuthorityDigest = pin;
  stored.relayIsolationDigest = relayPlacement(input).isolationDigest;
  const decision = { memberId: member.memberId, role: member.role, sessionId: member.sessionId, promptId: 1, at,
    requestId: randomUUID(), decisionId: randomUUID(), result: "allowed", delivery: "receipt" } as const;
  run.permissionAgentDecisions = [decision];
  await assert.rejects(broker.request(session, "inspect"));
  clear = true;
  run.permissionAgentDecisions = [{ ...decision, sessionId: randomUUID() }];
  await assert.rejects(broker.request(session, "inspect"));
  run.permissionAgentDecisions = [{ ...decision, result: "undeliverable", delivery: "uncertain" }];
  await assert.rejects(broker.request(session, "inspect"));
  assert.equal(proxy.remote.reads, 0);
  run.permissionAgentDecisions = [decision];
  assert.equal((await broker.request(session, "inspect")).state, "absent");
  proxy.remote.onRead = () => { clear = false; };
  await assert.rejects(broker.request(session, "create"));
  assert.equal(proxy.writes.length, 0);
});

test("clean delivery publishes only a reviewed head and a branch creation cannot fast-forward an occupied branch", async t => {
  const { stored, run, approved, broker, mirror, switches, publisher } = await reviewed(t);
  approved.status = "running";
  assert.equal(publisher.needsPublication(stored), false);
  assert.equal(publisher.publicationGate(stored, "reviewer"), false);
  assert.throws(() => publisher.publicationGate(stored, "delivery"), /matching publication/);
  approved.status = "stopped";
  assert.equal(publisher.needsPublication(stored), true);
  switches.budget = false;
  assert.equal(broker.canPush(stored, true), false);
  switches.budget = true;
  assert.equal(broker.canPush(stored, true), true);
  const ref = "refs/heads/" + run.branch;
  git(mirror, "update-ref", ref, run.baseCommit);
  const push = () => publishTeamHead(run.workspace, mirror, run.headCommit!, run.branch, undefined, undefined, undefined, undefined, undefined, true);
  assert.equal((await push()).published, false);
  assert.equal(git(mirror, "rev-parse", ref), run.baseCommit);
  git(mirror, "update-ref", "-d", ref);
  assert.equal((await push()).published, true);
  assert.equal(git(mirror, "rev-parse", ref), run.headCommit);
});
