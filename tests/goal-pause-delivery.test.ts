import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TeamError } from "../packages/host/src/teams.js";
import { ago, delivering } from "./fixtures/goal-delivery-record.js";
import { deliveryInternals, endedSession } from "./fixtures/team-delivery-record.js";
import { waitFor } from "./helpers.js";

const TEXT = "The branch is pushed and has no pull request. Open it.";
const GO_ON = (id: string) => new RegExp(`The host recorded no report from the delivery agent before the stop\\. Two minutes after its end, \`infinite goal resume ${id} "TEXT"\` starts another delivery agent, which inspects the branch and the pull request first\\.`);
const CANCEL = (id: string) => new RegExp(`cannot start another delivery agent.*\`infinite goal cancel ${id}\` ends the goal`);
const NO_TEXT = /^delivery-reconciliation-unavailable: No delivery of this goal waits for your text\. Resume the goal without text\.$/;
const HALT = "Halted by the owner for this test.";
type Harness = Awaited<ReturnType<typeof record>>;

async function record(kind: "finite" | "standing") {
  const h = await delivering(kind), inside = deliveryInternals(h.teams);
  endedSession(h);
  inside.save(h.stored);
  return { ...h, inside, id: h.goal().id, agents: () => h.run.members.filter(member => member.role === "delivery") };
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

test("the owner's text does not continue a goal's run that blocked by itself", { timeout: 60_000 }, async () => {
  const h = await record("finite");
  try {
    Object.assign(h.member, { status: "stopped" });
    Object.assign(h.run, { status: "blocked", blockCode: "missing-agent-report", lastActivityAt: ago(3) });
    await h.goals.pause(h.id, h.act());
    assert.match(await resume(h, { text: TEXT }), NO_TEXT);
    assert.deepEqual([h.goal().status, h.run.status, h.agents().length], ["paused", "blocked", 1]);
  } finally { await h.close(); }
});
