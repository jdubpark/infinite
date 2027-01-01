import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import express from "express";
import { EvidenceStore } from "../packages/host/src/evidence/store.js";
import { OperationReceiptStore } from "../packages/host/src/evidence/operation-receipts.js";
import { registerOperationRoutes } from "../packages/host/src/operation-routes.js";
import { hostProcesses, type HostProcesses } from "../packages/host/src/process-census.js";
import { TeamError } from "../packages/host/src/teams.js";
import { ago, delivering, restarted } from "./fixtures/goal-delivery-record.js";
import { deliveryInternals, endedSession } from "./fixtures/team-delivery-record.js";
import { waitFor } from "./helpers.js";
import { listen } from "./remote-fixture.js";

const TEXT = "The branch is pushed and has no pull request. Open it.";
const GO_ON = (id: string) => new RegExp(`The host recorded no report from the delivery agent before the stop\\. Two minutes after its end, \`infinite goal resume ${id} "TEXT"\` starts another delivery agent, which inspects the branch and the pull request first\\.`);
const CANCEL = (id: string) => new RegExp(`cannot start another delivery agent.*\`infinite goal cancel ${id}\` ends the goal`);
const NO_TEXT = /^delivery-reconciliation-unavailable: No delivery of this goal waits for your text\. Resume the goal without text\.$/;
const HALT = "Halted by the owner for this test.";
type Harness = Awaited<ReturnType<typeof record>>;

function opened(h: Awaited<ReturnType<typeof delivering>>) {
  endedSession({ teams: h.teams, id: h.run.id, member: h.member });
  return { ...h, inside: deliveryInternals(h.teams), id: h.goal().id, agents: () => h.run.members.filter(member => member.role === "delivery") };
}
async function record(kind: "finite" | "standing") {
  const h = opened(await delivering(kind));
  h.inside.save(h.stored);
  return h;
}
const answer = (action: Promise<unknown>) => action.then(() => "accepted", error => {
  assert.ok(error instanceof TeamError, String(error));
  return `${error.code}: ${error.message}`;
});
const resume = (h: Harness, extra: { text?: string; requestId?: string } = {}) => answer(h.goals.resume(h.id, h.act(extra)));

async function stopped(h: Harness) {
  await h.step();
  assert.deepEqual([h.goal().status, h.held().control, h.run.status], ["paused", undefined, "paused"], h.goal().reason);
  await h.inside.step(h.stored);
  assert.deepEqual([h.stored.halt, h.member.status], [undefined, "stopped"], h.run.reason);
  h.run.lastActivityAt = ago(1);
}
async function refused(h: Harness, message: RegExp, extra: { text?: string } = {}) {
  const before = structuredClone(h.held()), run = structuredClone(h.stored), said = await resume(h, extra), after = structuredClone(h.held());
  await h.step();
  assert.equal(h.goal().status, "paused", `the resume was ${said}, and the goal now says: ${h.goal().reason}`);
  assert.match(said, message);
  assert.deepEqual(after, before);
  assert.deepEqual(h.stored, run);
}
async function prepared(h: Harness, agents = 2) {
  await waitFor(() => Promise.resolve(h.agents().length === agents && !h.stored.pending), Boolean, 20_000);
  await h.teams.idle();
}
async function goesOn(h: Harness, agents = 2) {
  await h.step();
  await prepared(h, agents);
  await h.step();
  await h.step();
  const next = h.agents().at(-1)!;
  assert.deepEqual([h.goal().status, h.held().control, h.run.status, h.agents().length, h.stored.deliveryAttempt?.memberId], ["running", undefined, "delivering", agents, next.memberId], h.goal().reason);
  assert.ok(next.contextFeedback?.includes(`Owner reconciliation instructions: ${TEXT}`), next.contextFeedback);
  Object.assign(next, { status: "stopped", startedAt: ago(0), report: { kind: "pull-request", headCommit: h.headCommit, pullRequestUrl: "https://github.com/example/app/pull/1", summary: "Opened the reviewed head for owner review." } });
  h.inside.consume(h.stored, next);
  await waitFor(() => Promise.resolve(h.stored.pending), pending => pending === undefined || Boolean(pending.failure), 20_000);
  if (h.goal().standing) h.goal().cycles[0]!.startedAt = ago(0);
  await h.step();
  assert.deepEqual([h.goal().status, h.goal().cycles[0]!.status], ["running", "ready-for-review"], h.goal().reason);
}

for (const [kind, how] of [["finite", "pause"], ["standing", "pause"], ["finite", "halt"], ["standing", "halt"]] as const)
test(`a ${kind} goal that a ${how} stopped during its delivery stays paused until the owner's text starts another delivery agent`, { timeout: 120_000 }, async () => {
  const h = await record(kind), haltId = randomUUID();
  try {
    if (how === "pause") await h.goals.pause(h.id, h.act());
    else await h.goals.haltPause({ haltId, reason: HALT }, () => true);
    await h.step();
    if (how === "pause") await refused(h, /^delivery-reconciliation-required: The goal is stopping its active team\./);
    await stopped(h);
    if (how === "halt") {
      const [outcome] = await h.goals.haltResume(haltId, () => undefined, false);
      await h.step();
      assert.deepEqual([h.goal().status, outcome?.result], ["paused", "refused"], h.goal().reason);
      assert.match(outcome?.reason ?? "", GO_ON(h.id));
    }
    await h.step();
    assert.match(h.goal().reason ?? "", GO_ON(h.id));
    assert.doesNotMatch(h.goal().reason ?? "", /Resume it when it is ready/);
    await refused(h, /^delivery-reconciliation-required: The host recorded no report/);
    await refused(h, /^delivery-reconciliation-unavailable: .*Try again after \d{4}-/, { text: TEXT });
    h.run.lastActivityAt = ago(3);
    assert.match(await answer(h.goals.resume(h.id, { ...h.act({ text: TEXT }), revision: h.goal().revision - 1 || 9 })), /^stale-goal-revision/);
    assert.deepEqual([h.goal().status, h.run.status, h.agents().length], ["paused", "paused", 1]);
    assert.equal(await resume(h, { text: TEXT }), "accepted");
    await goesOn(h);
  } finally { await h.close(); }
});

test("the owner's text continues a goal whose queued delivery agent was stopped by a pause while the audit gate was closed", { timeout: 120_000 }, async () => {
  const h = await record("finite"), { options, manager } = h.teams as unknown as { options: { audit?: unknown }; manager: { state?: unknown } }, closed = { gate: { allows: () => false } };
  const turns = async (count: number) => {
    for (let turn = 0; turn < count; turn++) {
      await h.inside.step(h.stored);
      await waitFor(() => Promise.resolve(h.stored.pending), pending => pending === undefined, 20_000);
      await h.teams.idle();
      await h.step();
    }
  };
  try {
    manager.state = async () => ({ status: "exited", seq: 0, attention: { state: "idle" } });
    options.audit = closed;
    Object.assign(h.member, { status: "reported", report: { kind: "blocked", summary: "The push was refused." } });
    await turns(5);
    delete options.audit;
    await turns(1);
    options.audit = closed;
    await turns(2);
    const queued = h.agents().at(-1)!;
    assert.deepEqual([h.goal().status, h.agents().length, queued.status, queued.startedAt, h.stored.deliveryAttempt?.memberId], ["running", 2, "queued", undefined, queued.memberId], h.goal().reason);
    await h.goals.pause(h.id, h.act());
    await turns(2);
    assert.deepEqual([...state(h), queued.status], ["paused", undefined, "paused", 2, 1, "stopped"], h.goal().reason);
    assert.match(h.goal().reason ?? "", GO_ON(h.id));
    h.run.lastActivityAt = ago(3);
    await refused(h, /^delivery-reconciliation-required: The host recorded no report/);
    await refused(h, /^delivery-reconciliation-unavailable: The host's audit gate holds every delivery/, { text: TEXT });
    delete options.audit;
    assert.equal(await resume(h, { text: TEXT }), "accepted");
    await goesOn(h, 3);
  } finally { await h.close(); }
});

const CLOSED: [string, (h: Harness) => void][] = [
  ["the delivery agent reported", h => { h.member.report = { kind: "blocked", summary: "The push was refused." }; }],
  ["the run is at its member limit", h => { h.run.goal!.maxMembers = h.run.members.length; }],
  ["the run belongs to an optimization relay", h => { h.run.relayApplied = true; }],
  ["the preparation of another agent failed in a way that the host never clears", h => {
    h.stored.pending = { id: randomUUID(), kind: "member", revision: 1, failure: { code: "team-root-unsafe", reason: "The team root is unsafe.", at: ago(1) } };
    h.stored.halt = "pause";
  }],
];
test("a goal whose delivery cannot go on names only the cancel, and the cancel ends it", { timeout: 120_000 }, async () => {
  const h = await record("finite");
  try {
    await h.goals.pause(h.id, h.act());
    await stopped(h);
    h.run.lastActivityAt = ago(3);
    const run = structuredClone(h.run), member = structuredClone(h.member);
    for (const [name, close] of CLOSED) {
      close(h);
      for (const extra of [{}, { text: TEXT }]) {
        const said = await resume(h, extra);
        assert.match(said, CANCEL(h.id), name);
        assert.doesNotMatch(said, /infinite goal resume/, name);
      }
      assert.deepEqual([h.goal().status, h.run.stopReason, h.agents().length], ["paused", undefined, 1], name);
      h.run.goal = structuredClone(run.goal);
      delete h.run.relayApplied;
      delete h.member.report;
      h.stored.pending = undefined;
      h.stored.halt = undefined;
      assert.deepEqual([h.run, h.member], [run, member], name);
    }
    await h.goals.cancel(h.id, h.act());
    await h.step();
    assert.deepEqual([h.goal().status, h.run.status], ["cancelled", "cancelled"], h.goal().reason);
  } finally { await h.close(); }
});

test("a goal paused outside a delivery refuses text and resumes without it", { timeout: 60_000 }, async () => {
  const h = await record("finite");
  try {
    delete h.stored.deliveryAttempt;
    h.run.status = "planning";
    await h.goals.pause(h.id, h.act());
    await stopped(h);
    await refused(h, NO_TEXT, { text: TEXT });
    assert.equal(await resume(h), "accepted");
    await h.step();
    assert.deepEqual([h.goal().status, h.held().control, h.run.status], ["running", undefined, "planning"], h.goal().reason);
  } finally { await h.close(); }
});

test("a paused goal keeps a run that blocked by itself during its delivery, and names only the cancel", { timeout: 60_000 }, async () => {
  const h = await record("finite");
  try {
    Object.assign(h.member, { status: "stopped" });
    Object.assign(h.run, { status: "blocked", blockCode: "missing-agent-report", lastActivityAt: ago(3) });
    await h.goals.pause(h.id, h.act());
    await h.step();
    await refused(h, CANCEL(h.id), { text: TEXT });
    await refused(h, CANCEL(h.id));
    assert.deepEqual([h.goal().activeTeamId, h.run.status, h.agents().length, h.runs().length], [h.run.id, "blocked", 1, 1]);
  } finally { await h.close(); }
});

type Saved = { control?: unknown };
async function unsaved(h: Harness, action: () => Promise<unknown>, fails = (_stored: Saved) => true) {
  const goals = h.goals as unknown as { save(stored: Saved): void }, save = goals.save.bind(h.goals);
  goals.save = stored => { if (fails(stored)) throw new Error("The goal could not be saved."); save(stored); };
  try { await assert.rejects(action(), /^Error: The goal could not be saved\.$/); } finally { goals.save = save; }
}
async function ready(h: Harness) {
  await h.goals.pause(h.id, h.act());
  await stopped(h);
  await h.step();
  h.run.lastActivityAt = ago(3);
  return h.act({ text: TEXT });
}
async function settled(h: Harness) {
  for (let pass = 0; pass < 3; pass++) { await h.inside.step(h.stored); await h.step(); }
}
const state = (h: Harness) => [h.goal().status, h.held().control, h.run.status, h.agents().length, h.runs().length];

const STOPS = ["before the goal is saved", "after the goal is saved", "while the agent is prepared", "after the agent is prepared"] as const;
for (const kind of ["finite", "standing"] as const) for (const at of STOPS)
test(`a host stop ${at} leaves a ${kind} goal with one new delivery agent at most`, { timeout: 120_000 }, async () => {
  let h = await record(kind);
  try {
    const body = await ready(h), sent = at === STOPS[2] || at === STOPS[3];
    if (at === STOPS[0]) await unsaved(h, () => h.goals.resume(h.id, body));
    else await h.goals.resume(h.id, body);
    assert.deepEqual([h.run.status, h.agents().length, h.stored.pending], ["paused", 1, undefined], "the run starts nothing before the goal is saved");
    if (sent) await unsaved(h, () => h.step(), stored => stored.control === undefined);
    if (at === STOPS[3]) await prepared(h);
    const stop = Date.now();
    h = opened(await restarted(h));
    if (at === STOPS[2]) {
      await settled(h);
      assert.deepEqual(state(h), ["blocked", undefined, "blocked", 1, 1], h.goal().reason);
      return;
    }
    assert.ok(Date.parse(h.run.lastActivityAt!) <= stop, "a restart does not start the two minutes of the run again");
    h.run.lastActivityAt = ago(3);
    assert.equal(h.goal().status, at === STOPS[0] ? "paused" : "running", h.goal().reason);
    assert.equal(await answer(h.goals.resume(h.id, body)), "accepted");
    await goesOn(h);
  } finally { await h.close(); }
});

test("the owner's text continues a delivery whose run still holds an earlier question that a direction replaced", { timeout: 120_000 }, async () => {
  const h = await record("finite"), { manager } = h.teams as unknown as { manager: { state?: unknown } };
  const { members, tasks, review } = h.run, { checkHead, deliveryAttempt, deliveryReviewApproval } = h.stored;
  const asker: typeof h.member = { ...structuredClone(h.member), memberId: randomUUID(), sessionId: randomUUID(), stopRequestId: randomUUID(), role: "project-manager", title: "project manager", status: "reported",
    report: { kind: "question", question: "Which summary is right?", options: ["The short one", "The long one"] } };
  try {
    manager.state = async () => ({ status: "exited", seq: 0, attention: { state: "idle" } });
    Object.assign(h.run, { status: "planning", members: [...members.filter(member => member !== h.member), asker], tasks: [], review: undefined });
    h.stored.deliveryAttempt = undefined;
    await h.inside.step(h.stored);
    await h.step();
    assert.deepEqual([h.goal().status, h.run.status, asker.status, h.run.decisions.length], ["needs-input", "needs-input", "waiting", 1], h.run.reason);
    await h.goals.steer(h.id, h.act({ text: "Keep the short summary." }));
    await h.step();
    await h.inside.step(h.stored);
    assert.deepEqual([h.goal().status, h.held().control, h.run.revision, h.stored.halt, asker.status, asker.revision], ["running", undefined, 2, undefined, "waiting", 1], h.goal().reason);
    for (const item of [...members, ...tasks]) item.revision = 2;
    Object.assign(h.run, { status: "delivering", members: [asker, ...members], tasks, review: { ...review, revision: 2 } });
    Object.assign(h.stored, { checkHead, deliveryAttempt: { ...deliveryAttempt, revision: 2 }, deliveryReviewApproval: { ...deliveryReviewApproval, revision: 2 } });
    const body = await ready(h);
    assert.match(h.goal().reason ?? "", GO_ON(h.id));
    assert.equal(await answer(h.goals.resume(h.id, body)), "accepted");
    await goesOn(h);
    assert.equal(asker.status, "waiting");
  } finally { await h.close(); }
});

for (const how of ["pause", "cancel", "halt"] as const) for (const received of [false, true])
test(`a ${how} stops a confirmed delivery that its run has ${received ? "" : "not "}received`, { timeout: 120_000 }, async () => {
  const h = await record("finite"), haltId = randomUUID();
  try {
    await h.goals.resume(h.id, await ready(h));
    if (received) { await h.step(); await prepared(h); }
    if (how === "halt") assert.equal((await h.goals.haltPause({ haltId, reason: HALT }, () => true))[0]?.result, "paused");
    else assert.equal(await answer(h.goals[how](h.id, h.act())), "accepted");
    await settled(h);
    const status = how === "cancel" ? "cancelled" : "paused";
    assert.deepEqual(state(h), [status, undefined, status, received ? 2 : 1, 1], h.goal().reason);
    assert.deepEqual(h.run.members.filter(member => member.status !== "stopped"), []);
    if (how === "halt") assert.equal((await h.goals.haltResume(haltId, () => undefined, false))[0]?.result, "refused");
    if (how !== "cancel") assert.match(h.goal().reason ?? "", GO_ON(h.id));
  } finally { await h.close(); }
});

test("a goal whose run does not take the confirmed text is paused again and can be resumed", { timeout: 120_000 }, async () => {
  const h = await record("finite"), teams = h.teams as unknown as { reconcileDelivery?: unknown };
  try {
    await h.goals.resume(h.id, await ready(h));
    h.run.permissionDecisions = [{ status: "pending" }] as unknown as typeof h.run.permissionDecisions;
    await h.step();
    assert.deepEqual(state(h), ["paused", undefined, "paused", 1, 1]);
    assert.match(h.goal().reason ?? "", /^An unresolved permission decision must be reconciled/);
    h.run.permissionDecisions = [];
    assert.equal(await resume(h, { text: TEXT }), "accepted");
    teams.reconcileDelivery = async () => { throw new Error("The run could not be saved."); };
    await assert.rejects(h.step(), /^Error: The run could not be saved\.$/);
    delete teams.reconcileDelivery;
    await h.step();
    assert.deepEqual(state(h), ["paused", undefined, "paused", 1, 1], "the goal sends the text only after a new confirmation");
    assert.equal(await resume(h, { text: TEXT }), "accepted");
    await goesOn(h);
  } finally { await h.close(); }
});

test("a goal whose step fails before its run has the confirmed text is paused again", { timeout: 60_000 }, async () => {
  const h = await record("finite"), goals = h.goals as unknown as { save(stored: Saved): void }, save = goals.save.bind(h.goals);
  let failures = 1;
  try {
    await h.goals.resume(h.id, await ready(h));
    goals.save = stored => { if (failures-- > 0) throw new Error("The goal could not be saved."); save(stored); };
    h.goals.start();
    await waitFor(() => Promise.resolve(h.goal().status), status => status === "paused", 10_000);
    await h.step();
    assert.deepEqual(state(h), ["paused", undefined, "paused", 1, 1], h.goal().reason);
    assert.match(h.goal().reason ?? "", /^The goal could not advance\./);
  } finally { await h.close(); }
});

test("a resume whose goal could not be saved changes nothing, and the same request is accepted over HTTP for good", { timeout: 120_000 }, async () => {
  const h = await record("finite"), { goals, teams } = h, saving = goals as unknown as { save(stored: unknown): void }, save = saving.save;
  const store = new EvidenceStore({ databasePath: join(h.f.host.root, "operations.sqlite3"), vaultKey: randomBytes(32) }), app = express();
  app.use(express.json());
  app.use((_req, res, next) => { Object.assign(res.locals, { deviceId: "owner-1", role: "owner" }); next(); });
  const none = () => ({ found: false as const, operationId: "", target: { kind: "mission" as const, id: "" }, entityExists: false });
  registerOperationRoutes(app, { teams, goals, missions: { lookupOperation: none }, receipts: new OperationReceiptStore(store), evidence: store, requireRole: () => (_req, _res, next) => next(),
    manager: { meta: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); }, events: (_id, after) => ({ events: [], cursor: after, more: false }), deletedReceipt: () => undefined, readDeletedReceipt: () => undefined } });
  app.post("/api/goals/:id/resume", async (req, res) => { res.json(await goals.resume(String(req.params.id), req.body)); });
  app.use(((_error, _req, res, _next) => { res.status(500).json({ code: "not-saved" }); }) as express.ErrorRequestHandler);
  const server = createServer(app), url = await listen(server);
  try {
    const body = await ready(h), before = structuredClone([h.held(), h.stored]);
    const send = async () => {
      const sent = await fetch(`${url}/api/goals/${h.id}/resume`, { method: "POST", headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": body.requestId }, body: JSON.stringify(body) });
      const said = await sent.json() as { code?: string; status?: string };
      return [sent.status, said.code ?? said.status];
    };
    const found = async () => (await (await fetch(`${url}/api/operations/goal/${h.id}/${body.requestId}`)).json() as { found: boolean }).found;
    saving.save = () => { throw new Error("The goal could not be saved."); };
    assert.deepEqual(await send(), [500, "not-saved"]);
    saving.save = save;
    assert.deepEqual([h.held(), h.stored], before);
    assert.equal(await found(), false, "no record says that the goal applied the request");
    assert.deepEqual(await send(), [200, "running"]);
    assert.deepEqual([await send(), await found()], [[200, "running"], true]);
    await goesOn(h);
    assert.deepEqual([await send(), h.agents().length], [[200, "running"], 2], "the same request is still answered after the delivery ended");
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.close();
    await h.close();
  }
});

for (const census of ["sees that the preparation ended", "cannot tell"] as const)
test(`a goal takes the owner's text again after a pause while another delivery agent was prepared, when the host ${census}`, { timeout: 120_000 }, async () => {
  const h = await record("finite"), { options } = h.teams as unknown as { options: { processes?: HostProcesses } };
  const statement = new RegExp(`The goal is stopping its active team\\..*\`infinite team processes-ended ${h.run.id}\``);
  const shows = (reason: RegExp) => waitFor(async () => { await settled(h); return h.goal().reason ?? ""; }, text => reason.test(text), 20_000);
  try {
    options.processes = { ...hostProcesses, census: async () => census === "cannot tell" ? { ok: false, problem: "prefix-unsupported" } : { ok: true, findings: [] } };
    await h.goals.resume(h.id, await ready(h));
    await h.step();
    assert.equal(h.stored.pending?.kind, "member");
    await h.goals.pause(h.id, h.act());
    await h.step();
    assert.match(h.goal().reason ?? "", /^The goal is stopping its active team\./);
    if (census === "cannot tell") {
      await shows(statement);
      await refused(h, statement);
      await refused(h, statement, { text: TEXT });
      await h.teams.processesEnded(h.run.id, { requestId: randomUUID() });
    }
    await shows(GO_ON(h.id));
    assert.deepEqual([...state(h), h.stored.pending, h.stored.halt, h.stored.deliveryAttempt?.memberId], ["paused", undefined, "paused", 1, 1, undefined, undefined, h.member.memberId]);
    await refused(h, /^delivery-reconciliation-required: The host recorded no report/);
    h.run.lastActivityAt = ago(3);
    assert.equal(await resume(h, { text: TEXT }), "accepted");
    await goesOn(h);
    assert.ok(h.agents().at(-1)!.contextFeedback?.includes(`Prior delivery member: ${h.member.memberId};`), "the new agent works from the earlier attempt");
  } finally { await h.close(); }
});

test("a paused standing goal keeps its paused run when its time limit passes during a delivery, and a resume waits for an extension (INF-786)", { timeout: 60_000 }, async () => {
  const h = await record("standing");
  try {
    await h.goals.pause(h.id, h.act());
    await stopped(h);
    h.goal().deadlineAt = ago(1);
    await settled(h);
    assert.equal(h.run.status, "paused");
    await refused(h, /^goal-deadline: /, { text: TEXT });
    await refused(h, /^goal-deadline: /);
    assert.match(h.goal().reason ?? "", GO_ON(h.id));
    assert.match(h.goal().reason ?? "", new RegExp(`\`infinite goal extend ${h.id} MINUTES\``));
    assert.deepEqual([h.goal().activeTeamId, h.runs().length], [h.run.id, 1]);
  } finally { await h.close(); }
});
