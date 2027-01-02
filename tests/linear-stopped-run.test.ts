import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { LinearService } from "../packages/host/src/linear.js";
import type { LinearTrackingView } from "../packages/host/src/linear-types.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import { teamGitArgs, teamOperationCommand } from "../packages/host/src/team-workspace.js";
import { TeamError, type TeamService } from "../packages/host/src/teams.js";
import type { Config } from "../packages/host/src/types.js";
import { startLinearServer } from "./fixtures/linear-server.js";
import { deliveryInternals, deliveryRecord, endedSession, type DeliveryStored } from "./fixtures/team-delivery-record.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { until } from "./fixtures/verdict-goals.js";

const CLOSED = "The Linear issue is closed, archived, or uses an unsupported workflow state. Further execution is stopped.";
const PULL_REQUEST = "https://github.com/example/app/pull/7";
const answer = (action: Promise<unknown>): Promise<[code: string, message?: string]> => action.then(() => ["accepted"], (error: unknown) => {
  if (error instanceof TeamError) return [error.code, error.message];
  throw error;
});
const outcome = async (action: Promise<unknown>) => (await answer(action))[0];

async function tracker(config: Config, key: Buffer, projectId: string, runId: string) {
  const server = await startLinearServer(), apiKeyFile = join(config.stateDir, "..", "linear-key");
  writeFileSync(apiKeyFile, server.apiKey, { mode: 0o600 });
  config.linear = { apiKeyFile, endpoint: server.endpoint };
  config.projects.find(project => project.id === projectId)!.linear = { teamId: server.teamId };
  const open = () => { const service = new LinearService(config, key); service.start(); return service; };
  let service = open();
  const view = (): LinearTrackingView | undefined => service.getTeam(runId, true);
  const inside = () => service as unknown as { records: Map<string, unknown>; force(stored: unknown): void };
  return {
    get service() { return service; }, view,
    synced: () => until(view, value => value?.status === "synced", "the confirmed Linear issue", 20_000),
    async move(type: "started" | "completed") {
      server.editIssue(view()!.issue!.id, { state: { id: randomUUID(), name: type, type } });
      inside().force(inside().records.get(`team:${runId}`));
      return until(view, value => value?.issue?.state.type === type, `the ${type} issue`, 20_000);
    },
    restart() { service.close(); service = open(); return service; },
    async close() { service.close(); await server.close(); assert.deepEqual(server.violations, []); },
  };
}

const shown = (stored: DeliveryStored) => ({ status: stored.run.status, blockCode: stored.run.blockCode, reason: stored.run.reason,
  revision: stored.run.revision, halt: stored.halt, pending: stored.pending && [stored.pending.kind, stored.pending.failure?.code],
  attempt: Boolean(stored.deliveryAttempt), receipt: Boolean(stored.run.deliveryReceipt) });
const act = (run: TeamRun) => ({ requestId: randomUUID(), revision: run.revision });
const passes = async (teams: TeamService, stored: DeliveryStored, count: number) => {
  for (let pass = 0; pass < count; pass++) { await deliveryInternals(teams).step(stored); await teams.idle(); }
};

async function planning() {
  const f = schedulerFixture(), now = new Date().toISOString();
  f.state.attention = initialAttention(now, true);
  f.run.members[0]!.startedAt = now;
  Object.assign(f.run, { linearTracking: true, headCommit: f.run.baseCommit });
  f.config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["-e", "0"] }] };
  f.writeTeam();
  const linear = await tracker(f.config, f.key, "fixture", f.run.id);
  const open = () => { const teams = f.openTeam({ linear: linear.service }); return { teams, stored: deliveryInternals(teams).records.get(f.run.id)! }; };
  const h = { f, linear, ...open(),
    async restart() { await h.teams.close(); linear.restart(); Object.assign(h, open()); await passes(h.teams, h.stored, 2); },
    async close() { await h.teams.close(); await linear.close(); f.close(); } };
  await passes(h.teams, h.stored, 1);
  await linear.synced();
  await passes(h.teams, h.stored, 1);
  assert.deepEqual([h.stored.run.status, h.stored.run.linear?.status, h.stored.halt], ["planning", "synced", undefined], h.stored.run.reason);
  return h;
}

test("control: with an open Linear issue a steer starts a new planner, and a later stop replaces the reason of the first", { timeout: 90_000 }, async () => {
  const h = await planning();
  try {
    assert.equal(await outcome(h.teams.steer(h.f.run.id, { ...act(h.stored.run), text: "Plan the smaller change." })), "accepted");
    for (const end = Date.now() + 40_000; !h.f.launches.length && h.stored.run.status !== "blocked" && Date.now() < end;) {
      await passes(h.teams, h.stored, 1);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.deepEqual([h.f.launches.length, h.stored.run.status, h.stored.run.revision], [1, "planning", 2], JSON.stringify(shown(h.stored)));
    const { block } = h.teams as unknown as { block(stored: DeliveryStored, error: TeamError): void };
    for (const [code, reason] of [["agent-blocked", "The agent stopped."], ["workspace-operation-failed", "The operation failed."]] as const) {
      block.call(h.teams, h.stored, new TeamError(409, code, reason));
      assert.deepEqual([h.stored.run.status, h.stored.run.blockCode, h.stored.run.reason], ["blocked", code, reason]);
    }
  } finally { await h.close(); }
});

for (const operation of [false, true]) for (const restarts of [false, true])
test(`a run keeps its closed Linear issue as its reason after the issue is open again, ${operation ? "with" : "without"} an open operation${restarts ? ", over a host restart" : ""}`, { timeout: 120_000 }, async (t: TestContext) => {
  const h = await planning(), { f, linear } = h;
  try {
    const { teams, stored } = h;
    if (operation) {
      const inside = teams as unknown as { operation(stored: DeliveryStored, kind: "result", perform: (signal: AbortSignal) => Promise<void>, complete: () => void): void };
      inside.operation(stored, "result", async signal => {
        const result = await teamOperationCommand({ command: "git", args: teamGitArgs(stored.run.workspace, ["-c", "alias.hold=!sleep 60", "hold"]) }, stored.run.workspace, signal, 60_000);
        if (result.exitCode !== 0 || result.interrupted || result.truncated)
          throw new TeamError(409, "workspace-operation-failed", "A team Git operation failed. The isolated workspace was preserved for inspection.");
      }, () => {});
      assert.equal(stored.pending?.kind, "result");
    }
    const closed = await linear.move("completed");
    assert.deepEqual([closed?.status, closed?.reason], ["blocked", CLOSED]);
    await deliveryInternals(teams).step(stored);
    const first = shown(stored);
    if (operation) await until(() => stored.pending?.failure, Boolean, "the stopped operation", 20_000);
    await passes(teams, stored, 2);
    const settled = shown(stored);

    if (restarts) await h.restart();
    const reopened = await linear.move("started");
    const asked = { resume: await outcome(h.teams.resume(f.run.id, act(h.stored.run))), continue: await outcome(h.teams.continueRun(f.run.id, act(h.stored.run))),
      steer: await outcome(h.teams.steer(f.run.id, { ...act(h.stored.run), text: "The issue is open again. Go on." })) };
    await passes(h.teams, h.stored, 3);
    const after = shown(h.stored);
    t.diagnostic(JSON.stringify({ first, settled, reopened: [reopened?.status, reopened?.issue?.state.type], asked, after, launches: f.launches.length }));

    for (const [when, state] of Object.entries({ first, settled, after }))
      assert.deepEqual([state.status, state.blockCode, state.reason, state.revision], ["blocked", "linear-issue-changed", CLOSED, 1], when);
    assert.deepEqual(settled.pending, operation ? ["result", "workspace-operation-failed"] : undefined);
    assert.deepEqual([reopened?.status, reopened?.reason], ["blocked", CLOSED], "Linear's refusal does not end when the issue is open again");
    assert.deepEqual(asked, { resume: "team-reconciliation-required", continue: "linear-reconciliation-required", steer: "linear-issue-changed" });
    assert.equal(f.launches.length, 0, "no agent starts after the issue was closed");
  } finally { await h.close(); }
});

test("the refused steer of a paused run names the branch only when it holds the recorded commit", { timeout: 90_000 }, async () => {
  const h = await planning(), { linear, teams, stored } = h, head = stored.run.headCommit!;
  try {
    assert.equal(await outcome(teams.pause(stored.run.id, act(stored.run))), "accepted");
    await passes(teams, stored, 2);
    await linear.move("completed");
    await passes(teams, stored, 2);
    const at = stored.run.createdAt, target = { repository: "example/app", branch: "infinite/summary" };
    const published = { publication: { ...target, commit: head, publishedAt: at } }, approved = { review: { verdict: "approved", summary: "Reviewed the head.", revision: 1 } };
    const refused = `${CLOSED} This run takes no further work, also when the issue is open again. Start a new run to continue the work.`;
    const named = `${refused} The recorded work is on branch infinite/summary of example/app.`, unproven = `${named} It has not passed both this run's checks and its review.`;
    for (const [name, run, checkHead, message] of [
      ["no publication", {}, undefined, refused],
      ["an older commit", { publication: { ...published.publication, commit: "0".repeat(40) } }, undefined, refused],
      ["no commit at all", { headCommit: undefined, publication: { ...target, failure: { commit: head, category: "network", attempts: 1, at, retryAt: at } } }, undefined, refused],
      ["the recorded commit", published, undefined, unproven],
      ["the recorded commit after its checks", published, head, unproven],
      ["the recorded commit after its review", { ...published, ...approved }, undefined, unproven],
      ["the recorded commit after its checks and its review", { ...published, ...approved }, head, named],
    ] as const) {
      Object.assign(stored.run, { headCommit: head, publication: undefined, review: undefined }, run);
      stored.checkHead = checkHead;
      assert.deepEqual(await answer(teams.steer(stored.run.id, { ...act(stored.run), text: "Go on." })), ["linear-issue-changed", message], name);
    }
    assert.deepEqual([stored.run.status, stored.run.revision, stored.run.steering], ["paused", 1, []]);
  } finally { await h.close(); }
});

test("a paused run records its closed Linear issue once and keeps the reason of its pause", { timeout: 120_000 }, async (t: TestContext) => {
  const h = await planning(), { linear, teams, stored } = h, inside = deliveryInternals(teams), { save } = inside, pause = "The owner halted this project.";
  let saves = 0;
  const recorded = () => h.stored.run.events.filter(event => event.text === CLOSED).length;
  try {
    assert.equal(await teams.haltPauseChild(stored.run.id, randomUUID(), pause), true);
    await passes(teams, stored, 2);
    assert.deepEqual([stored.run.status, stored.halt, stored.run.reason], ["paused", undefined, pause], JSON.stringify(shown(stored)));
    inside.save = record => { saves++; save.call(teams, record); };
    const watch = async () => {
      const from = stored.run.events.length;
      saves = 0;
      await new Promise(resolve => setTimeout(resolve, 5_000));
      return { entries: stored.run.events.slice(from).map(event => event.text), saves, recorded: recorded(), view: teams.get(stored.run.id).reason, ...shown(stored) };
    };
    teams.start();
    const open = await watch();
    await linear.move("completed");
    await until(() => stored.run.linear?.status, status => status === "blocked", "the run's view of the closed issue", 10_000);
    const closed = await watch();
    await linear.move("started");
    await until(() => stored.run.linear?.issue?.state.type, type => type === "started", "the run's view of the reopened issue", 10_000);
    const reopened = await watch();
    await h.restart();
    const restarted = { recorded: recorded(), view: h.teams.get(stored.run.id).reason, ...shown(h.stored) };
    t.diagnostic(JSON.stringify({ seconds: 5, open, closed, reopened, restarted }));
    assert.deepEqual([open.status, open.entries, open.recorded, open.view], ["paused", [], 0, pause], "control: nothing is written while the issue is open");
    for (const [when, state] of Object.entries({ closed, reopened, restarted }))
      assert.deepEqual([state.status, state.blockCode, state.reason, state.view, state.recorded], ["paused", undefined, pause, `${pause} ${CLOSED}`, 1], when);
    for (const [when, state] of Object.entries({ closed, reopened })) {
      assert.deepEqual(state.entries, [], when);
      assert.ok(state.saves <= 2, `${state.saves} saves in 5 seconds after the issue was ${when}`);
    }
  } finally { await h.close(); }
});

test("a resume of a paused run with a closed Linear issue blocks the run and starts no agent", { timeout: 90_000 }, async (t: TestContext) => {
  const h = await planning(), { linear, teams, stored } = h, id = stored.run.id;
  try {
    assert.equal(await outcome(teams.pause(id, act(stored.run))), "accepted");
    await passes(teams, stored, 2);
    await linear.move("completed");
    await passes(teams, stored, 2);
    const paused = { view: teams.get(id).reason, ...shown(stored) };
    const resume = await outcome(teams.resume(id, act(stored.run))), resumed = shown(stored);
    await passes(teams, stored, 3);
    const after = { view: teams.get(id).reason, ...shown(stored) };
    t.diagnostic(JSON.stringify({ paused, resume, resumed, after, launches: h.f.launches.length }));
    assert.deepEqual([paused.status, paused.reason, paused.view], ["paused", undefined, CLOSED]);
    assert.deepEqual([resume, resumed.status], ["accepted", "planning"]);
    assert.deepEqual([after.status, after.blockCode, after.reason, after.view, h.f.launches.length], ["blocked", "linear-issue-changed", CLOSED, CLOSED, 0]);
  } finally { await h.close(); }
});

for (const closes of [false, true])
test(`a delivery agent reports its merge ${closes ? "after Linear closed the issue" : "while the issue is open (control)"}`, { timeout: 120_000 }, async (t: TestContext) => {
  const h = await deliveryRecord("merge", undefined, undefined, { reviewLineage: true }), { config } = h.f.host;
  const linear = await tracker(config, readFileSync(config.keyFile), "rehearsal", h.id);
  try {
    endedSession(h);
    let ended = false, reports = 0, reads = 0;
    const envelope = { requestId: randomUUID(), runId: h.id, memberId: h.member.memberId, revision: h.member.revision,
      report: { kind: "delivery", headCommit: h.headCommit, pullRequestUrl: PULL_REQUEST, mergeCommit: h.headCommit, summary: "Merged pull request 7." } };
    const state = () => ({ status: ended ? "exited" : "running", seq: reports, screen: "", attention: initialAttention(new Date().toISOString(), true) });
    Object.assign((h.teams as unknown as { manager: object }).manager, { state: async () => state(), stopTeamSession: async () => { ended = true; return state(); },
      events: (_session: string, cursor: number) => {
        reads++;
        return cursor < reports ? { cursor: reports, events: [{ seq: 1, at: new Date().toISOString(), type: "team-report", data: envelope }], more: false } : { cursor, events: [], more: false };
      } });
    Object.assign(h.teams, { linear: linear.service });
    Object.assign(h.run, { linearTracking: true });
    Object.assign(h.member, { status: "running", startedAt: new Date().toISOString() });
    deliveryInternals(h.teams).save(h.stored);
    await passes(h.teams, h.stored, 1);
    await linear.synced();
    await passes(h.teams, h.stored, 1);
    assert.deepEqual([h.run.status, h.run.linear?.status, h.member.status], ["delivering", "synced", "running"], h.run.reason);

    if (closes) await linear.move("completed");
    reports = 1; reads = 0;
    await passes(h.teams, h.stored, 1);
    await until(() => h.stored.pending, pending => pending === undefined || Boolean(pending.failure), "the recorded report", 20_000);
    await passes(h.teams, h.stored, 2);
    const end = shown(h.stored), member = [h.member.status, h.member.report?.kind, `${reads} journal reads`];
    const refusals: Record<string, Record<string, string>> = {};
    if (closes) for (const issue of ["closed", "reopened"]) {
      if (issue === "reopened") await linear.move("started");
      const text = "The pull request is merged.";
      refusals[issue] = { steer: await outcome(h.teams.steer(h.id, { ...act(h.run), text })), resume: await outcome(h.teams.resume(h.id, act(h.run))),
        continue: await outcome(h.teams.continueRun(h.id, act(h.run))), "reconcile-delivery": await outcome(h.teams.reconcileDelivery(h.id, { ...act(h.run), text })),
        pull: await outcome(h.teams.bundle(h.id)) };
    }
    if (closes) refusals.last = { cancel: await outcome(h.teams.cancel(h.id, act(h.run))) };
    await passes(h.teams, h.stored, 2);
    t.diagnostic(JSON.stringify({ end, member, refusals, final: shown(h.stored), receipt: h.run.deliveryReceipt?.pullRequestUrl }));
    if (!closes) assert.deepEqual([end.status, end.receipt, end.attempt], ["merged", true, false], end.reason);
    else {
      assert.deepEqual([end.status, end.blockCode, end.reason, end.receipt, end.attempt], ["blocked", "linear-issue-changed", CLOSED, false, true]);
      assert.deepEqual(refusals.last, { cancel: "accepted" });
    }
  } finally { await h.teams.close(); await linear.close(); await h.f.close(); }
});
