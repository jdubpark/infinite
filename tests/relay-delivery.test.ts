import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { relayPlacement, relayReadiness } from "../packages/host/src/goal-relay-placement.js";
import { deliveryAttempt, RelayDelivery } from "../packages/host/src/relay-delivery.js";
import { relayPublisher, relayPublisherReady } from "../packages/host/src/relay-publisher.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_MEMBER_ROLES, SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { TeamConsumer, type ConsumerHost } from "../packages/host/src/team-consumer.js";
import { deliveryPromptStale, teamContext, teamPrompt } from "../packages/host/src/team-prompts.js";
import { TeamPublisher } from "../packages/host/src/team-publisher.js";
import { publishTeamHead } from "../packages/host/src/team-workspace.js";
import type { TeamLineup, TeamMember, TeamReport } from "../packages/host/src/team-types.js";
import type { Stored, TeamServiceOptions } from "../packages/host/src/teams.js";
import type { Session } from "../packages/host/src/types.js";
import { relayPublisherFixture } from "./fixtures/relay-publisher.js";
import { git, commit } from "./fixtures/sprite-collect.js";
import { launcherFixture, projectId } from "./fixtures/sprite-launcher.js";

const reviewer = { id: "review", label: "Reviewer", model: "gpt-6.3-astra", effort: "xhigh", provider: "codex", tier: "strong" } as const;
const author = { id: "worker", label: "Worker", model: "claude-sonnet", effort: "high", provider: "claude", tier: "strong" } as const;
const lineup: TeamLineup = { coordinator: author, implementers: [author], integrator: author, reviewer };
const at = "2026-01-01T00:00:00.000Z";

async function fixture(t: TestContext) {
  const { hostConfig: config, stored, member, slots, sprites, relayPermissions } = await launcherFixture(t, undefined, { prepare: true });
  const { run } = stored, { workspace, baseCommit } = run;
  assert.ok(stored.root);
  const mirror = join(stored.root, "mirror");
  git(workspace, "clone", "--no-local", workspace, mirror);
  writeFileSync(join(workspace, "tracked"), "checked");
  const headCommit = commit(workspace);
  git(workspace, "clone", "--no-local", workspace, member.cwd);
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
  const service = Object.assign(sprites, { codex: { ready: () => switches.reviewer } });
  const input = { config, sprites: service, relayPermissions, projectId, projectContexts: slots.projectContexts, lineup };
  const assigned = { cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  const sessionId = randomUUID(), memberId = randomUUID();
  Object.assign(member, { runId: id, sessionId, memberId, baseCommit: headCommit, role: "delivery", status: "running",
    provider: author.provider, modelProfile: author, sprite: { ...assigned, name: "delivery" } });
  const approved: TeamMember = { ...member, role: "reviewer", memberId: randomUUID(), sessionId: randomUUID(), status: "stopped",
    sprite: { ...assigned, name: "reviewer" }, provider: reviewer.provider, modelProfile: reviewer,
    report: { kind: "review", verdict: "approved", summary: "Checked." } };
  run.members.push(approved);
  Object.assign(run, { id, branch, headCommit, lineup, relayApplied: true, delivery: { ...delivery }, status: "delivering",
    round: 0, steering: [], intentCheck: "on", goal: { id: randomUUID(), parentRunId: randomUUID(), cycle: 3, revision: 1,
      successCriteria: "Meet the bound", allowedPaths: ["src"], evidence: [], nonGoals: [], previousWork: [] },
    publication: { repository: source.repository, branch, commit: headCommit, publishedAt: at },
    review: { verdict: "approved", revision: 1, summary: "Checked." } });
  Object.assign(stored, { prepared: true, checkHead: headCommit, deliveryReviewLineage: { headCommit, families: ["claude"], unknown: false },
    deliveryReviewApproval: { reviewerMemberId: approved.memberId, headCommit, revision: 1, round: 0 } });
  const session = { id: sessionId, team: { runId: id, revision: 1, memberId, role: "delivery" }, provider: "claude",
    projectId, teamModelProfile: author, runtime: { transport: "sprite", sprite: member.sprite } } as Session;
  const records = new Map([[id, stored]]);
  const status = () => ({ ...source, mirrorHead: mergeCommit });
  const options: TeamServiceOptions = { sprites: service as unknown as TeamServiceOptions["sprites"],
    source: { isGithub: () => true, mirrorPath: () => mirror, status, refresh: async () => status() } };
  const saves: Stored["deliveryAttempt"][] = [];
  const host = { config, records, options, relayPermissions, manager: slots,
    assertBudget: () => assert.ok(switches.budget), save: (value: Stored) => {
      if (!switches.save) throw new Error("write failed");
      saves.push(structuredClone(value.deliveryAttempt));
    } };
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
  stored.deliveryAttempt = deliveryAttempt(run, member);
  const report: TeamReport = { kind: "delivery", headCommit, mergeCommit,
    pullRequestUrl: `https://github.com/${source.repository}/pull/12`, summary: "Host confirmed." };
  return { host, stored, member, session, approved, proxy, run, broker, saves, open, report, switches, mirror, input };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function consume({ host, broker, stored, member }: Fixture, report: TeamReport) {
  let operation: Promise<void> | undefined;
  const consumer = new TeamConsumer({
    ...host, relayDelivery: broker, assertDelivery() {}, event() {}, emitWith() {}, prefixFor: () => undefined,
    enqueue: async (_id: string, work: () => void) => work(),
    startInProject: async (_id: string, work: () => Promise<unknown>) => work(),
    operation: (_stored: Stored, _kind: string, perform: (signal: AbortSignal) => Promise<void>, complete: () => void) => {
      stored.pending = { kind: "result" } as Stored["pending"];
      operation = perform(new AbortController().signal).then(complete).finally(() => { delete stored.pending; });
    },
  } as unknown as ConsumerHost);
  member.status = "stopped";
  member.report = report;
  consumer.consume(stored, member);
  assert.ok(operation);
  await operation;
}

test("the isolated publisher requires a separate report and retains the verified squash from the project mirror", async t => {
  const f = await fixture(t);
  const { run, stored, broker, member, session, proxy, report, saves } = f;
  member.prompt = teamPrompt(run, "delivery", undefined, undefined, "claude", author);
  assert.match(member.prompt, /mcp__infinite_team__publication/);
  assert.doesNotMatch(member.prompt, /git push|gh pr|delivery-repair|delivery-reconciliation|--match-head-commit/);
  assert.equal(deliveryPromptStale(run, member), false);
  assert.equal(teamContext(run, undefined, undefined, "reviewer").authority.delivery, undefined);
  assert.deepEqual(teamContext(run, undefined, undefined, "delivery").authority.delivery, run.delivery);
  await assert.rejects(broker.request(session, "create"));
  assert.equal((await broker.request(session, "inspect")).state, "absent");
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
  await consume(f, report);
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
  await assert.rejects(consume({ ...f, broker: resumed }, { ...report, mergeCommit: report.headCommit }));
  assert.equal(f.run.deliveryReceipt, undefined);
  proxy.remote.merged.tree.oid = "e".repeat(40);
  await assert.rejects(consume({ ...f, broker: resumed }, report));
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

test("clean delivery publishes only a reviewed head and a branch creation cannot fast-forward an occupied branch", async t => {
  const { host, stored, run, approved, broker, mirror, switches } = await fixture(t);
  delete stored.deliveryAttempt;
  delete run.publication;
  run.members = [approved];
  run.status = "reviewing";
  const publisher = new TeamPublisher({ ...host, relayDelivery: broker, event() {}, retentionNow: () => at,
    enqueue: async (_id, fn) => fn() });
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
