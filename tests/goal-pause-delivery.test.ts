import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import express from "express";
import { EvidenceStore } from "../packages/host/src/evidence/store.js";
import { OperationReceiptStore } from "../packages/host/src/evidence/operation-receipts.js";
import { registerOperationRoutes } from "../packages/host/src/operation-routes.js";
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
async function prepared(h: Harness) {
  await waitFor(() => Promise.resolve(h.agents().length === 2 && !h.stored.pending), Boolean, 20_000);
  await h.teams.idle();
}
async function goesOn(h: Harness) {
  await prepared(h);
  await h.step();
  await h.step();
  const next = h.agents().at(-1)!;
  assert.deepEqual([h.goal().status, h.held().control, h.run.status, h.agents().length, h.stored.deliveryAttempt?.memberId], ["running", undefined, "delivering", 2, next.memberId], h.goal().reason);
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

const CLOSED: [string, (h: Harness) => void][] = [
  ["the delivery agent reported", h => { h.member.report = { kind: "blocked", summary: "The push was refused." }; }],
  ["the run is at its member limit", h => { h.run.goal!.maxMembers = h.run.members.length; }],
  ["the run belongs to an optimization relay", h => { h.run.relayApplied = true; }],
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
      assert.deepEqual([h.run, h.member], [run, member], name);
    }
    await h.goals.cancel(h.id, h.act());
    await h.step();
    assert.deepEqual([h.goal().status, h.run.status], ["cancelled", "cancelled"], h.goal().reason);
  } finally { await h.close(); }
});

for (const again of ["without text", "with the same request"] as const)
test(`a goal that a host stop left paused after its run took the owner's text goes on when the owner resumes it ${again}`, { timeout: 120_000 }, async () => {
  const h = await record("finite"), requestId = randomUUID(), goals = h.goals as unknown as { save(stored: unknown): void }, save = goals.save;
  try {
    await h.goals.pause(h.id, h.act());
    await stopped(h);
    await h.step();
    h.run.lastActivityAt = ago(3);
    const before = structuredClone(h.goal());
    goals.save = () => { throw new Error("The host stopped before this save."); };
    await assert.rejects(h.goals.resume(h.id, { ...h.act({ text: TEXT }), requestId }), /The host stopped before this save/);
    goals.save = save;
    assert.deepEqual([h.goal(), h.run.status], [before, "delivering"]);
    if (again === "without text") {
      await prepared(h);
      await refused(h, NO_TEXT, { text: TEXT });
    }
    assert.equal(await resume(h, again === "without text" ? {} : { text: TEXT, requestId }), "accepted");
    assert.equal(h.held().control, undefined, "the run is not paused, so it gets no resume");
    await goesOn(h);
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

async function confirmed(h: Harness, goalSaved: boolean) {
  const goals = h.goals as unknown as { save(stored: unknown): void }, save = goals.save;
  await h.goals.pause(h.id, h.act());
  await stopped(h);
  await h.step();
  h.run.lastActivityAt = ago(3);
  h.inside.save(h.stored);
  const body = h.act({ text: TEXT });
  if (!goalSaved) goals.save = () => { throw new Error("The host stopped before this save."); };
  if (goalSaved) await h.goals.resume(h.id, body);
  else await assert.rejects(h.goals.resume(h.id, body), /The host stopped before this save/);
  goals.save = save;
  return body;
}
async function settled(h: Harness) {
  for (let pass = 0; pass < 3; pass++) { await h.inside.step(h.stored); await h.step(); }
}

for (const kind of ["finite", "standing"] as const)
test(`a paused ${kind} goal keeps its run when the host stops while another delivery agent is prepared`, { timeout: 120_000 }, async () => {
  let h = await record(kind);
  try {
    await confirmed(h, false);
    assert.equal(h.stored.pending?.kind, "member");
    h = opened(await restarted(h));
    await settled(h);
    assert.deepEqual([h.run.status, h.stored.halt, h.agents().length, Boolean(h.stored.deliveryAttempt)], ["blocked", undefined, 1, true], h.run.reason);
    const said = [await resume(h), await resume(h, { text: TEXT })];
    await h.step();
    assert.deepEqual([h.goal().status, h.goal().activeTeamId, h.runs().length], ["paused", h.run.id, 1], `${said.join(" | ")} | ${h.goal().reason}`);
    for (const text of [...said, h.goal().reason ?? ""]) assert.match(text, CANCEL(h.id));
    await h.goals.cancel(h.id, h.act());
    await h.step();
    assert.deepEqual([h.goal().status, h.goal().activeTeamId, h.runs().length], ["cancelled", undefined, 1], h.goal().reason);
  } finally { await h.close(); }
});

test("a host stop at either save starts one delivery agent at most for the owner's text", { timeout: 240_000 }, async t => {
  for (const goalSaved of [false, true]) for (const agentPrepared of [false, true]) {
    const at = `goal saved: ${goalSaved}, agent prepared: ${agentPrepared}`;
    let h = await record("finite");
    try {
      const body = await confirmed(h, goalSaved);
      if (agentPrepared) await prepared(h);
      h = opened(await restarted(h));
      const agents = agentPrepared ? 2 : 1;
      assert.equal(h.agents().length, agents, at);
      if (agentPrepared) assert.equal(h.stored.deliveryAttempt?.memberId, h.agents()[1]!.memberId, at);
      else await settled(h);
      const again = await answer(h.goals.resume(h.id, body));
      await h.step();
      await h.step();
      t.diagnostic(`${at}: the same request was ${again}; the goal is ${h.goal().status}, the run is ${h.run.status}`);
      assert.deepEqual([h.goal().status, h.run.status, h.agents().length, h.runs().length],
        agentPrepared ? ["running", "delivering", agents, 1] : [goalSaved ? "blocked" : "paused", "blocked", agents, 1], `${at}: ${h.goal().reason}`);
    } finally { await h.close(); }
  }
});

test("the same resume sent again over HTTP is accepted after the goal's save failed", { timeout: 120_000 }, async () => {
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
    await goals.pause(h.id, h.act());
    await stopped(h);
    await h.step();
    h.run.lastActivityAt = ago(3);
    const body = h.act({ text: TEXT });
    const send = async () => {
      const sent = await fetch(`${url}/api/goals/${h.id}/resume`, { method: "POST", headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": body.requestId }, body: JSON.stringify(body) });
      const said = await sent.json() as { code?: string; status?: string };
      return [sent.status, said.code ?? said.status];
    };
    const found = async () => (await (await fetch(`${url}/api/operations/goal/${h.id}/${body.requestId}`)).json() as { found: boolean }).found;
    saving.save = () => { throw new Error("The goal could not be saved."); };
    assert.deepEqual(await send(), [500, "not-saved"]);
    saving.save = save;
    assert.deepEqual([h.goal().status, h.run.status], ["paused", "delivering"]);
    assert.equal(await found(), false, "no record says that the goal applied the request");
    await prepared(h);
    assert.deepEqual(await send(), [200, "running"]);
    assert.deepEqual([await send(), await found()], [[200, "running"], true]);
    await goesOn(h);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.close();
    await h.close();
  }
});

test("a pause while another delivery agent is prepared leaves a goal that names the cancel", { timeout: 120_000 }, async () => {
  const h = await record("finite");
  try {
    await confirmed(h, true);
    await h.goals.pause(h.id, h.act());
    await h.step();
    assert.match(h.goal().reason ?? "", /^The goal is stopping its active team\./);
    await waitFor(() => Promise.resolve(h.stored.pending?.failure), Boolean, 20_000);
    await h.teams.idle();
    await settled(h);
    assert.match(h.goal().reason ?? "", CANCEL(h.id));
    await refused(h, CANCEL(h.id), { text: TEXT });
    await refused(h, CANCEL(h.id));
    await h.goals.cancel(h.id, h.act());
    await settled(h);
    assert.deepEqual([h.goal().status, h.goal().activeTeamId, h.run.status, h.agents().length], ["cancelled", undefined, "cancelled", 1], h.goal().reason);
  } finally { await h.close(); }
});

test("a paused standing goal keeps the run that its time limit cancelled during a delivery", { timeout: 60_000 }, async () => {
  const h = await record("standing");
  try {
    await h.goals.pause(h.id, h.act());
    await stopped(h);
    h.goal().deadlineAt = ago(1);
    await settled(h);
    assert.equal(h.run.status, "cancelled");
    await refused(h, CANCEL(h.id), { text: TEXT });
    await refused(h, CANCEL(h.id));
    assert.match(h.goal().reason ?? "", CANCEL(h.id));
    assert.deepEqual([h.goal().activeTeamId, h.runs().length], [h.run.id, 1]);
  } finally { await h.close(); }
});
