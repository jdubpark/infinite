import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { oneShotPermissionOption, type Prompt } from "@infinite/attention";
import { claimControl, waitFor } from "./helpers.js";
import { fixture, limitLineup } from "./team-fixture.js";
import { LEGACY_DEFAULT_PERMISSION_SCOPES, type TeamLineup, type TeamView } from "../packages/host/src/team-types.js";
import type { PermissionOutcome, PermissionPipeline, PermissionRequest } from "../packages/host/src/permission-agent-types.js";
import { InteractivePermissionDelivery, type DeliveryLedgerState, type PermissionDeliveryLedger } from "../packages/host/src/permission-delivery.js";
import { HeadlessPermissionChannel, channelToken } from "../packages/host/src/permission-headless.js";
import { promptOwner } from "../packages/host/src/notifier.js";
import { permissionAgentFixture } from "./helpers/permission-agent.js";
import { requesterNotice } from "../packages/host/src/permission-policy.js";
import { teamPrompt } from "../packages/host/src/team-prompts.js";
import type { Manager } from "../packages/host/src/manager.js";

const lineup: TeamLineup = {
  ...limitLineup,
  coordinator: { ...limitLineup.coordinator, id: "claude-coordinator", label: "Claude coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
};

function memoryLedger(): PermissionDeliveryLedger {
  const rows = new Map<string, { decisionId: string; state: DeliveryLedgerState }>();
  return { get: id => rows.get(id), set: (id, entry) => { rows.set(id, { decisionId: entry.decisionId, state: entry.state }); } };
}

function fakePipeline(outcome: (request: PermissionRequest) => PermissionOutcome, served = true) {
  const calls = { decide: [] as PermissionRequest[], deliveries: [] as { decisionId: string; kind: string }[], ended: [] as string[] };
  const pipeline: PermissionPipeline = {
    serves: () => served ? { served: true } : { served: false, reason: "not-covered" },
    classOf: () => undefined,
    decide: async request => { calls.decide.push(structuredClone(request)); return outcome(request); },
    applicable: () => true,
    recordDelivery: (decisionId, kind) => { calls.deliveries.push({ decisionId, kind }); },
    taskEnded: taskId => { calls.ended.push(taskId); },
  };
  return { pipeline, calls };
}

async function waitingRun(f: Awaited<ReturnType<typeof fixture>>) {
  const created = await f.host.fetchApi("/teams", "owner", f.create());
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
  const runId = created.body.id as string;
  const waiting = await waitFor(async () => {
    const run = await f.get(runId);
    const target = run.members.find(member => member.taskId === "a");
    const session = target ? await f.host.fetchApi(`/sessions/${target.sessionId}`) : undefined;
    return { run, target, session };
  }, value => value.session?.body.attention?.state === "needs-you" && value.session.body.attention.prompt?.kind === "permission", 60000);
  assert.equal(waiting.run.permissionAgentDecisions, undefined, "without a pipeline the dialog stays with the owner");
  return { runId, target: waiting.target!, prompt: waiting.session!.body.attention.prompt as Prompt };
}

async function servedRun(outcome: (request: PermissionRequest) => PermissionOutcome, options: { served?: boolean; holdControl?: boolean } = {}) {
  const f = await fixture("permissions-off-navigate", lineup);
  const { runId, target, prompt } = await waitingRun(f);
  if (options.holdControl) await claimControl(f.host, target.sessionId, "controller");
  const service = await f.openTeamService({ start: false });
  const { pipeline, calls } = fakePipeline(outcome, options.served ?? true);
  const delivery = new InteractivePermissionDelivery({ pipeline: () => pipeline, ledger: memoryLedger() });
  service.usePermissionAgent({ pipeline, delivery });
  service.start();
  const answerFile = join(f.receipts, `${runId}.agent-answer.json`);
  const answer = async () => {
    await waitFor(async () => existsSync(answerFile), Boolean);
    return JSON.parse(readFileSync(answerFile, "utf8")) as { option: number; text: string };
  };
  return { f, runId, target, prompt, service, delivery, calls, answer };
}

const HOST_DECISION_FIELDS = ["at", "decisionId", "delivery", "memberId", "promptId", "requestId", "result", "role", "sessionId", "taskId", "code", "interruptClass"];

test("a served member's dialog is decided by the permission agent and answered once with its one-shot accept", { timeout: 180000 }, async () => {
  const decisionId = randomUUID();
  const run = await servedRun(() => ({ kind: "allow", decisionId, strongTier: false }));
  try {
    const decided = await waitFor(async () => run.service.get(run.runId), view => view.permissionAgentDecisions?.some(item => item.result === "allowed") === true, 45000);
    assert.equal(run.calls.decide.length, 1, "one decision for one dialog");
    const request = run.calls.decide[0]!;
    assert.equal(request.requester.kind, "team-member");
    assert.equal(request.requester.projectId, "rehearsal");
    assert.equal(request.requester.taskId, run.runId, "the task is the run, across members and revisions");
    assert.equal(request.requester.assignment, `team:${run.runId}:${run.target.role}:task:a`);
    assert.equal(request.requester.sessionRoot, realpathSync(run.target.cwd), "the session root is the member's own clone");
    assert.equal(request.prompt?.id, run.prompt.id);
    assert.equal(request.shape.oneShotAccept, true);
    assert.equal(request.shape.oneShotReject, true);
    assert.ok(request.evidence?.digest, "the request carries the bounded workspace evidence");
    assert.deepEqual(run.calls.deliveries.map(item => item.kind), ["intent", "receipt"], "the intent is recorded before the key, then the receipt");
    assert.deepEqual(await run.answer(), { option: 0, text: "" }, "the dialog received its one-shot accept and no text");
    const recorded = decided.permissionAgentDecisions!.find(item => item.result === "allowed")!;
    assert.equal(recorded.decisionId, decisionId);
    assert.equal(recorded.delivery, "receipt");
    for (const key of Object.keys(recorded)) assert.ok(HOST_DECISION_FIELDS.includes(key), `run status holds host fields only: ${key}`);
    assert.ok(decided.events.some(event => event.text === `The permission agent allowed a provider request (member ${recorded.memberId}, ${recorded.role}).`));
    const settled = await waitFor(async () => run.service.get(run.runId), view => ["ready-for-review", "blocked"].includes(view.status), 120000);
    assert.equal(settled.status, "ready-for-review", JSON.stringify({ reason: settled.reason, events: settled.events.slice(-5) }));
    assert.equal(run.calls.decide.length, 1, "a delivered dialog is never decided again");
    assert.deepEqual(run.calls.ended, [run.runId], "the pipeline hears once that the run ended");
  } finally { await run.f.close(); }
});

test("a reject reaches the member only through its one-shot reject option, and run status shows the code", { timeout: 180000 }, async () => {
  const decisionId = randomUUID();
  const run = await servedRun(() => ({ kind: "reject", decisionId, code: "unrelated", notice: requesterNotice("unrelated") }));
  try {
    const decided = await waitFor(async () => run.service.get(run.runId), view => view.permissionAgentDecisions?.some(item => item.result === "rejected") === true, 45000);
    const recorded = decided.permissionAgentDecisions!.find(item => item.result === "rejected")!;
    assert.equal(recorded.code, "unrelated");
    assert.equal(recorded.delivery, "receipt");
    assert.deepEqual(await run.answer(), { option: 2, text: requesterNotice("unrelated") },
      "the reject went through the one-shot reject option, followed by the host's fixed notice and nothing else");
    for (const key of Object.keys(recorded)) assert.ok(HOST_DECISION_FIELDS.includes(key), `run status holds host fields only: ${key}`);
    assert.ok(decided.events.some(event => event.text === `The permission agent rejected a provider request (member ${recorded.memberId}, ${recorded.role}, code unrelated).`));
    const member = decided.members.find(item => item.memberId === recorded.memberId)!;
    assert.equal(member.permissionBlocked, undefined, "an ordinary reject does not block the member");
    assert.equal(run.calls.decide.length, 1);
  } finally { await run.f.close(); }
});

test("a locked assignment is shown as blocked on a permission through the member's host status", { timeout: 180000 }, async () => {
  const run = await servedRun(() => ({ kind: "reject", decisionId: randomUUID(), code: "locked", notice: requesterNotice("locked") }));
  try {
    const decided = await waitFor(async () => run.service.get(run.runId), view => view.members.some(member => member.permissionBlocked?.code === "locked"), 45000);
    const member = decided.members.find(item => item.permissionBlocked)!;
    assert.equal(member.taskId, "a");
    assert.ok(decided.events.some(event => event.text.startsWith(`Member ${member.memberId} (${member.role}) is blocked on a permission:`)));
  } finally { await run.f.close(); }
});

test("a dialog of a project the permission agent does not serve is never handed to it", { timeout: 180000 }, async () => {
  const run = await servedRun(() => { throw new Error("an unserved project is never decided"); }, { served: false });
  try {
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.equal(run.calls.decide.length, 0);
    assert.equal(run.delivery.holder(run.target.sessionId, run.prompt.id), "owner");
    assert.equal(run.service.promptOwner(run.target.sessionId, run.prompt), "user", "the owner keeps the dialog, with today's notification");
    const view: TeamView = run.service.get(run.runId);
    assert.equal(view.permissionAgentDecisions, undefined);
  } finally { await run.f.close(); }
});

test("a person holding input control keeps the dialog: nothing is decided or sent", { timeout: 180000 }, async () => {
  const run = await servedRun(() => { throw new Error("a dialog under a person's control is never decided"); }, { holdControl: true });
  try {
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.equal(run.calls.decide.length, 0);
    assert.equal(run.calls.deliveries.length, 0);
    assert.equal(run.delivery.holder(run.target.sessionId, run.prompt.id), "owner", "the notifier treats it as the person's, as today");
  } finally { await run.f.close(); }
});

test("a coordinator review under way when the permission agent starts to serve the run never answers the dialog", { timeout: 180000 }, async () => {
  const f = await fixture("permissions-revoke", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const runId = created.body.id as string;
    await waitFor(() => f.get(runId), run => run.permissionDecisions?.some(decision => decision.status === "reviewing") === true &&
      existsSync(join(f.receipts, `${runId}.judge-ready`)), 60000);
    const service = await f.openTeamService({ start: false });
    const { pipeline, calls } = fakePipeline(() => ({ kind: "owner", decisionId: randomUUID(), interruptClass: "credentials" }));
    service.usePermissionAgent({ pipeline, delivery: new InteractivePermissionDelivery({ pipeline: () => pipeline, ledger: memoryLedger() }) });
    service.start();
    writeFileSync(join(f.receipts, `${runId}.judge-release`), "release", { mode: 0o600 });
    const settled = await waitFor(async () => service.get(runId),
      view => view.permissionDecisions?.every(decision => !["pending", "reviewing", "approved", "answering"].includes(decision.status)) === true, 60000);
    const decision = settled.permissionDecisions![0]!;
    assert.equal(decision.status, "stale", JSON.stringify(decision));
    assert.equal(decision.receipt, undefined, "the coordinator's approval sent no key");
    assert.equal(settled.permissionsRevokedAt, undefined, "the owner revoked nothing; the authority moved to the permission agent");
    assert.ok(settled.events.some(event => event.text === "The permission agent now decides this run's provider requests; its coordinator reviews were retired."));
    await waitFor(async () => calls.decide.length, count => count > 0, 60000);
    assert.equal(service.get(runId).permissionDecisions!.length, 1, "no further coordinator review starts for a served run");
  } finally { await f.close(); }
});

test("a coordinator answer already inside the manager when the permission agent starts to serve the run is refused under the lease", { timeout: 180000 }, async () => {
  const f = await fixture("permissions-revoke", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const runId = created.body.id as string;
    await waitFor(() => f.get(runId), run => run.permissionDecisions?.some(decision => decision.status === "reviewing") === true &&
      existsSync(join(f.receipts, `${runId}.judge-ready`)), 60000);
    let entered = false, release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const service = await f.openTeamService({
      start: false,
      manager: manager => {
        const answer = manager.answerTeamPermission.bind(manager);
        manager.answerTeamPermission = async (...args) => { entered = true; await held; return answer(...args); };
      },
    });
    let served = false;
    const { pipeline, calls } = fakePipeline(() => ({ kind: "owner", decisionId: randomUUID(), interruptClass: "credentials" }));
    pipeline.serves = () => served ? { served: true } : { served: false, reason: "not-covered" };
    service.usePermissionAgent({ pipeline, delivery: new InteractivePermissionDelivery({ pipeline: () => pipeline, ledger: memoryLedger() }) });
    service.start();
    writeFileSync(join(f.receipts, `${runId}.judge-release`), "release", { mode: 0o600 });
    await waitFor(async () => entered, value => value, 60000);
    assert.equal(service.get(runId).permissionDecisions![0]!.status, "answering");
    served = true;
    await new Promise(resolve => setTimeout(resolve, 3000));
    release();
    const settled = await waitFor(async () => service.get(runId),
      view => view.permissionDecisions?.every(decision => !["pending", "reviewing", "approved", "answering"].includes(decision.status)) === true, 60000);
    const decision = settled.permissionDecisions![0]!;
    assert.notEqual(decision.status, "answered", JSON.stringify(decision));
    assert.equal(decision.receipt, undefined, "the coordinator's approval sent no key");
    await waitFor(async () => calls.decide.length, count => count > 0, 60000);
  } finally { await f.close(); }
});

test("a coordinator answer whose fence the worker did not confirm keeps the run from switching to the permission agent", { timeout: 180000 }, async () => {
  const f = await fixture("permissions-revoke", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const runId = created.body.id as string;
    await waitFor(() => f.get(runId), run => run.permissionDecisions?.some(decision => decision.status === "reviewing") === true &&
      existsSync(join(f.receipts, `${runId}.judge-ready`)), 60000);
    let entered = false, release!: () => void, fenceWorks = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    let manager!: Manager;
    const service = await f.openTeamService({
      start: false,
      manager: value => {
        manager = value;
        const answer = value.answerTeamPermission.bind(value);
        value.answerTeamPermission = async (...args) => { entered = true; await held; return answer(...args); };
        const fence = value.invalidateTeamPermission.bind(value);
        value.invalidateTeamPermission = async (...args) => fenceWorks ? fence(...args) : "uncertain";
      },
    });
    let served = false;
    const { pipeline } = fakePipeline(() => ({ kind: "owner", decisionId: randomUUID(), interruptClass: "credentials" }));
    pipeline.serves = () => served ? { served: true } : { served: false, reason: "not-covered" };
    service.usePermissionAgent({ pipeline, delivery: new InteractivePermissionDelivery({ pipeline: () => pipeline, ledger: memoryLedger() }) });
    service.start();
    writeFileSync(join(f.receipts, `${runId}.judge-release`), "release", { mode: 0o600 });
    await waitFor(async () => entered, value => value, 60000);
    const member = service.get(runId).members.find(item => item.taskId === "a")!;
    const session = manager.meta(member.sessionId).session;
    served = true;
    await service.permissionAuthorityChanged();
    assert.equal(service.get(runId).permissionDecisions![0]!.status, "uncertain");
    assert.equal(service.permissionAgentLive(session), false, "an unconfirmed fence blocks the switch");
    await service.permissionAuthorityChanged();
    assert.equal(service.permissionAgentLive(session), false, "and keeps blocking it");
    fenceWorks = true;
    await service.permissionAuthorityChanged();
    assert.equal(service.permissionAgentLive(session), true);
    release();
    const settled = await waitFor(async () => service.get(runId), view => view.permissionDecisions![0]!.receipt !== undefined ||
      !["answering"].includes(view.permissionDecisions![0]!.status), 60000);
    assert.equal(settled.permissionDecisions![0]!.receipt, undefined, "the coordinator's approval sent no key");
  } finally { await f.close(); }
});

test("a coordinator answer whose result was not confirmed keeps the run from switching until the worker confirms its fence", { timeout: 180000 }, async () => {
  const f = await fixture("permissions-revoke", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const runId = created.body.id as string;
    await waitFor(() => f.get(runId), run => run.permissionDecisions?.some(decision => decision.status === "reviewing") === true &&
      existsSync(join(f.receipts, `${runId}.judge-ready`)), 60000);
    let fenceWorks = false;
    let manager!: Manager;
    const service = await f.openTeamService({
      start: false,
      manager: value => {
        manager = value;
        value.answerTeamPermission = async () => { throw new Error("The worker did not answer in time."); };
        const fence = value.invalidateTeamPermission.bind(value);
        value.invalidateTeamPermission = async (...args) => fenceWorks ? fence(...args) : "uncertain";
      },
    });
    let served = false;
    const { pipeline } = fakePipeline(() => ({ kind: "owner", decisionId: randomUUID(), interruptClass: "credentials" }));
    pipeline.serves = () => served ? { served: true } : { served: false, reason: "not-covered" };
    service.usePermissionAgent({ pipeline, delivery: new InteractivePermissionDelivery({ pipeline: () => pipeline, ledger: memoryLedger() }) });
    service.start();
    writeFileSync(join(f.receipts, `${runId}.judge-release`), "release", { mode: 0o600 });
    await waitFor(async () => service.get(runId), view => view.permissionDecisions?.[0]?.status === "uncertain", 60000);
    const member = service.get(runId).members.find(item => item.taskId === "a")!;
    const session = manager.meta(member.sessionId).session;
    served = true;
    await service.permissionAuthorityChanged();
    assert.equal(service.permissionAgentLive(session), false, "an answer whose result was not confirmed blocks the switch");
    fenceWorks = true;
    await service.permissionAuthorityChanged();
    assert.equal(service.permissionAgentLive(session), true);
  } finally { await f.close(); }
});

test("an owner act that makes the permission agent serve a run retires its coordinator reviews at once, without the scheduler", { timeout: 180000 }, async () => {
  const f = await fixture("permissions-revoke", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const runId = created.body.id as string;
    await waitFor(() => f.get(runId), run => run.permissionDecisions?.some(decision => decision.status === "reviewing") === true &&
      existsSync(join(f.receipts, `${runId}.judge-ready`)), 60000);
    let manager!: Manager;
    const service = await f.openTeamService({ start: false, manager: value => { manager = value; } });
    let served = false;
    const { pipeline } = fakePipeline(() => ({ kind: "owner", decisionId: randomUUID(), interruptClass: "credentials" }));
    pipeline.serves = () => served ? { served: true } : { served: false, reason: "not-covered" };
    service.usePermissionAgent({ pipeline, delivery: new InteractivePermissionDelivery({ pipeline: () => pipeline, ledger: memoryLedger() }) });
    await service.permissionAuthorityChanged();
    assert.equal(service.get(runId).permissionDecisions![0]!.status, "reviewing", "a run the agent does not serve keeps its review");
    const member = service.get(runId).members.find(item => item.taskId === "a")!;
    const session = manager.meta(member.sessionId).session;
    served = true;
    assert.equal(service.permissionAgentLive(session), false, "the agent waits for the switch");
    await service.permissionAuthorityChanged();
    const view = service.get(runId);
    assert.equal(view.permissionDecisions![0]!.status, "stale", JSON.stringify(view.permissionDecisions));
    assert.ok(view.events.some(event => event.text === "The permission agent now decides this run's provider requests; its coordinator reviews were retired."));
    assert.equal(service.permissionAgentLive(session), true, "after the switch the agent serves the run");
    served = false;
    assert.equal(service.permissionAgentLive(session), false);
    served = true;
    assert.equal(service.permissionAgentLive(session), false);
  } finally { await f.close(); }
});

test("member instructions say a reject is final and its effect must not be reached another way", () => {
  const run = { id: randomUUID(), projectId: "rehearsal", provider: "claude", title: "t", objective: "o", revision: 1, status: "implementing",
    members: [], tasks: [], decisions: [], checks: [], steering: [], events: [], baseCommit: "a".repeat(40), workspace: "/home/dev/projects/infinite",
    branch: "team/x", parallelism: 1, round: 0, createdAt: "2026-11-14T00:00:00.000Z", updatedAt: "2026-11-14T00:00:00.000Z" } as never;
  for (const role of ["project-manager", "implementer", "integrator", "reviewer", "delivery"] as const)
    assert.match(teamPrompt(run, role, role === "implementer" ? { id: "a", title: "A", instructions: "Do a.", paths: ["a.txt"], dependsOn: [], revision: 1, status: "pending" } as never : undefined),
      /A rejected permission request is final for that request\. Do not reach the same effect with another tool, command, or route\./, role);
});

async function delegatedRelay(t: test.TestContext, policy: "coordinator" | "workspace-only") {
  const team = await fixture("permissions-off-navigate", lineup);
  t.after(() => team.close());
  const { runId: id, target } = await waitingRun(team);
  const service = await team.openTeamService({ start: false });
  const manager = service["manager"], agent = service["permissions"], stored = service["record"](id), { run } = stored;
  const member = run.members.find(item => item.sessionId === target.sessionId)!;
  const session = manager.meta(member.sessionId).session;
  const state = await waitFor(() => manager.state(session.id, true), row => row.status === "running" && row.attention.state === "needs-you"
    && row.attention.prompt !== undefined && oneShotPermissionOption(row.attention.prompt) === 0, 30_000);
  const prompt = state.attention.prompt!;
  const project = team.host.config.projects.find(item => item.id === run.projectId)!;
  const configured = project.team!;
  if (policy === "coordinator") {
    configured.permissions = { mode: "coordinator", scope: "Read the assigned workspace", maxDecisions: 2 };
    run.permissions = structuredClone(configured.permissions);
  }
  run.relayApplied = true;
  assert.equal(agent.relayAuthorityRequired(project.id, ["clean"]), true, "a missing permission service cannot prove the project has no grant");
  service.usePermissionAgent({});
  assert.equal(agent.relayAuthorityRequired(project.id), true, "a failed pipeline startup cannot prove the project has no grant");
  assert.equal(agent.relayAuthority(project.id), undefined);
  assert.equal(service.promptOwner(session.id, prompt), "user", "the coordinator cannot claim a relay without a permission agent");
  const f = permissionAgentFixture(project);
  t.after(() => f.close());
  service.usePermissionAgent(f);
  assert.equal(agent.relayAuthorityRequired(project.id), policy === "coordinator");
  assert.equal(agent.relayAuthority(project.id), undefined);
  f.delegation.delegate("workspace-one", { requestId: randomUUID() }, { deviceId: "owner-device" });
  assert.equal(agent.relayAuthorityRequired(project.id), true);
  f.reports.light = { verdict: "allow", note: "read the assigned file" };
  f.reports.strong = { verdict: "allow", note: "read the assigned file", noInterruptClass: true };
  service.usePermissionAgent({ pipeline: f.pipeline, delivery: new InteractivePermissionDelivery({ pipeline: () => f.pipeline, ledger: undefined }) });
  assert.equal(agent.relayAuthority(project.id), undefined, "delivery requires a ledger");
  service.usePermissionAgent(f);
  await service.permissionAuthorityChanged();
  assert.equal(service.permissionAgentLive(session), false, "the saved authority is missing");
  if (configured.permissions) {
    configured.permissions.scope = LEGACY_DEFAULT_PERMISSION_SCOPES[0]!;
    assert.equal(agent.relayAuthority(project.id), undefined, "the legacy policy would change when pinned");
    configured.permissions = structuredClone(run.permissions);
  }
  const authority = agent.relayAuthority(project.id);
  assert.ok(authority);
  stored.relayAuthorityDigest = authority;
  await service.permissionAuthorityChanged();
  assert.equal(service.permissionAgentLive(session), true);
  assert.equal(JSON.stringify(service.get(id)).includes(authority), false);
  assert.equal(JSON.stringify(service.permissionAgentTask(session)).includes(authority), false);
  return { f, service, manager, session, team, stored, run, id, agent, project, member, state, configured };
}

test("an applied relay keeps a delegated prompt with its owner if the policy changes during delivery", { timeout: 120_000 }, async t => {
  const { f, service, manager, session, team, stored, run, id, agent, project, member, state, configured } = await delegatedRelay(t, "coordinator");
  const answer = manager.answerAgentPermission.bind(manager);
  manager.answerAgentPermission = async (...args) => {
    configured.permissions!.maxDecisions++;
    run.permissions!.maxDecisions++;
    return answer(...args);
  };
  const unknown = { ...state.attention, prompt: { ...state.attention.prompt!, pinned: false } };
  agent.handOffPermission(stored, member, { ...state, attention: unknown });
  assert.equal(agent.agentBusy(id), false);
  assert.equal(promptOwner({ id: session.id, attention: unknown }, f.delivery, service), "user", "a dialog that the host does not recognize is never handed over");
  agent.handOffPermission(stored, member, state);
  assert.equal(agent.relayAuthority(project.id, [id]), undefined, "evidence collection already holds the prior run");
  assert.equal(agent.relayPublicationClear(project.id, id), false);
  await waitFor(async () => agent.agentBusy(id), busy => !busy, 30_000);
  const [decision] = f.journal.decisions({ taskId: id });
  assert.equal(decision?.verdict, "allow");
  assert.deepEqual(f.journal.deliveries(decision.id).map(event => event.kind), ["intent", "refusal"]);
  assert.equal(existsSync(join(team.receipts, `${id}.agent-answer.json`)), false);
  assert.equal(promptOwner({ id: session.id, attention: (await manager.state(session.id, true)).attention }, f.delivery, service), "user");
  assert.equal(await agent.maybeStartPermissionReview(stored, member, state), false);
  assert.equal(run.permissionDecisions?.length ?? 0, 0);
  assert.equal(service.permissionAgentLive(session), false);
  assert.equal(service.permissionAgentTask(session), undefined);
});

test("an applied relay honors owner interrupts and withholds a headless resume after a delegation change", { timeout: 120_000 }, async t => {
  const { f, service, session, run, id, agent, project } = await delegatedRelay(t, "workspace-only");
  const key = randomBytes(32);
  const channel = new HeadlessPermissionChannel({
    key, services: f,
    sessions: { meta: () => ({ session: { ...session, headless: { channel: true } } }), list: async () => [] },
    teamLive: current => service.permissionAgentLive(current), teamTask: current => service.permissionAgentTask(current),
  });
  const request = { v: 1, sessionId: session.id, token: channelToken(key, session.id) };
  assert.equal(agent.relayPublicationClear(project.id, id), true);
  const call = { toolName: "Bash", toolInput: { command: "ssh-keygen" }, toolUseId: "toolu_1" };
  const interrupt = await channel.handle({ ...request, op: "class", call });
  assert.equal(interrupt.result, "owner");
  assert.equal(interrupt.interruptClass, "credentials");
  assert.equal(f.turns.length, 0);
  assert.equal(run.permissionAgentDecisions, undefined);
  assert.equal(agent.relayAuthority(project.id, [id]), undefined, "the journal holds a headless owner decision");
  assert.equal(agent.relayPublicationClear(project.id, id), false);
  const read = { toolName: "Bash", toolInput: { command: "cat original.txt" }, toolUseId: "toolu_2" };
  const result = await channel.handle({ ...request, op: "decide", call: read, requestId: `headless:${session.id}:toolu_2` });
  assert.equal(result.result, "allow");
  const resume = { ...request, op: "resume", call, sessionRoot: interrupt.sessionRoot, decisionId: interrupt.decisionId, deliveryKey: interrupt.deliveryKey };
  assert.deepEqual(await channel.handle(resume), { result: "ok" });
  f.delegation.delegate("workspace-one", { requestId: randomUUID(), direction: "Only inspect tests" }, { deviceId: "owner-device" });
  assert.ok(f.pipeline.serves(project.id).served);
  assert.deepEqual(await channel.handle(resume), { result: "withheld", reason: "stale" });
  assert.deepEqual(await channel.handle({ ...request, op: "class", call }), { result: "not-served" });
  f.delegation.revoke("workspace-one", { requestId: randomUUID() }, { deviceId: "owner-device" });
  assert.equal(agent.relayAuthorityRequired(project.id, ["clean"]), false);
  assert.equal(agent.relayAuthorityRequired(project.id, [id]), true, "revocation cannot hide a headless decision");
  assert.equal(agent.relayAuthority(project.id), undefined);
  assert.equal(service.permissionAgentLive(session), false);
});
