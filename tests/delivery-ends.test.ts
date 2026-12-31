import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { git, limitLineup } from "./team-fixture.js";
import { waitFor } from "./helpers.js";
import { TeamError, type Stored } from "../packages/host/src/teams.js";
import { AuthorityFenceError } from "../packages/host/src/authority/types.js";
import { teamRetentionState } from "../packages/host/src/team-retention.js";
import type { FuseGate } from "../packages/host/src/fuse/types.js";
import type { TeamMember, TeamReport, TeamRun } from "../packages/host/src/team-types.js";
import { deliveryInternals, deliveryRecord, endedSession } from "./fixtures/team-delivery-record.js";

type Harness = Awaited<ReturnType<typeof deliveryRecord>>;
type ManagerStub = {
  events(sessionId: string, cursor: number): { cursor: number; events: unknown[]; more: boolean };
  state(sessionId: string): Promise<unknown>;
  stopTeamSession(sessionId: string): Promise<{ status: string; seq: number }>;
  createTeamSession(): Promise<{ status: string }>;
  meta(sessionId: string): unknown;
};
const PULL_REQUEST = "https://github.com/example/app/pull/7";
const COMMAND = /Two minutes after (?:its|the agent's) end, `infinite team reconcile-delivery [0-9a-f-]+ "TEXT"` starts another delivery agent/;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const managerOf = (h: Harness) => (h.teams as unknown as { manager: ManagerStub }).manager;
const internalsOf = (h: Harness) => deliveryInternals(h.teams);
const latest = (h: Harness) => h.run.members.at(-1)!;
const UNREAD = /could not read the delivery agent's journal up to the confirmed end of its session, so it does not know whether the agent reported.*can still be cancelled/;
const FINISHED = new RegExp(`reported a finished delivery: ${PULL_REQUEST}\\. .*Compare that pull request on GitHub with this run before you cancel it`);

async function record(mode: "merge" | "pr", patch: Partial<TeamRun> = {}) {
  const h = await deliveryRecord(mode, undefined, undefined, { reviewLineage: true });
  h.run.lineup = structuredClone(limitLineup);
  Object.assign(h.run, patch);
  endedSession(h);
  managerOf(h).state = async () => ({ status: "exited", seq: 0, attention: { state: "idle" } });
  return h;
}

async function ends(h: Harness, member: TeamMember, report: TeamReport) {
  Object.assign(member, { status: "stopped", startedAt: member.startedAt ?? minutesAgo(10), report });
  const before = h.run.members.length;
  internalsOf(h).consume(h.stored, member);
  await waitFor(() => Promise.resolve(h.stored.pending), pending => pending === undefined || Boolean(pending.failure), 20_000);
  await h.teams.idle();
  if (h.stored.halt) await internalsOf(h).step(h.stored);
  if (h.run.recovery?.status === "stopping") {
    await internalsOf(h).step(h.stored);
    await waitFor(() => Promise.resolve(h.stored.pending), pending => pending === undefined || Boolean(pending.failure), 20_000);
    await h.teams.idle();
  }
  return h.run.members.length > before ? latest(h) : undefined;
}
async function stepped(h: Harness) {
  await internalsOf(h).step(h.stored);
  await h.teams.idle();
  await internalsOf(h).step(h.stored);
}

const code = (action: Promise<unknown>) => action.then(() => "accepted", error => {
  assert.ok(error instanceof TeamError, String(error));
  return `${error.code}: ${error.message}`;
});
const request = (h: Harness) => ({ requestId: randomUUID(), revision: h.run.revision, text: "The remote state was inspected." });
async function refused(h: Harness, message: RegExp, label?: string) {
  const before = structuredClone(h.stored), file = join(h.f.host.config.stateDir, "teams", `${h.id}.sealed`), saved = () => existsSync(file) ? readFileSync(file, "utf8") : "", bytes = saved();
  assert.match(await code(h.teams.reconcileDelivery(h.id, request(h))), message, label);
  assert.deepEqual(h.stored, before, label);
  assert.equal(saved(), bytes, `the route wrote the team file: ${label}`);
}
async function replaced(h: Harness) {
  h.run.lastActivityAt = minutesAgo(3);
  const before = h.run.members.length;
  await h.teams.reconcileDelivery(h.id, request(h));
  await waitFor(() => Promise.resolve(h.run.members.length > before && !h.stored.pending), Boolean, 20_000);
  await h.teams.idle();
  const next = latest(h);
  assert.deepEqual([h.run.members.length, next.role, next.status, next.revision, next.baseCommit, h.stored.deliveryAttempt?.memberId, h.run.status],
    [before + 1, "delivery", "queued", h.run.revision, h.headCommit, next.memberId, "delivering"]);
  return next;
}

const deadlineAt = () => new Date(Date.now() + 3_600_000).toISOString();
const owners: Record<string, () => Partial<TeamRun>> = {
  standalone: () => ({}),
  goal: () => ({ goal: { id: randomUUID(), revision: 1, cycle: 1, successCriteria: "The change is delivered.", nonGoals: [], allowedPaths: ["."], evidence: [], previousWork: [], deadlineAt: deadlineAt(), maxMembers: 30 } }),
  mission: () => ({ missionId: randomUUID() }),
  handoff: () => ({ handoff: { sourceSessionId: randomUUID(), checkpointHead: "a".repeat(40), deadlineAt: deadlineAt(), maxMembers: 30, project: {} as never } }),
};
for (const [owner, patch] of Object.entries(owners)) test(`a ${owner} run whose automatic delivery recovery is used up ${owner === "standalone" ? "opens the owner's route" : "can only be cancelled"}`, { timeout: 90_000 }, async () => {
  const h = await record("merge", patch());
  try {
    let member: TeamMember | undefined = h.member;
    for (const summary of ["The push was refused.", "The checks could not be read.", "The merge was refused."]) {
      assert.ok(member, `${summary} ${h.run.status} ${h.run.reason}`);
      member = await ends(h, member, { kind: "blocked", summary });
    }
    assert.equal(member, undefined);
    assert.deepEqual([h.run.status, h.run.deliveryRecovery?.status, h.run.deliveryRecovery?.attempts, h.stored.halt], ["blocked", "exhausted", 2, undefined]);
    if (owner === "standalone") { await replaced(h); return; }
    await refused(h, /Only standalone teams can reconcile/);
    assert.equal(await code(h.teams.cancel(h.id, { requestId: randomUUID(), revision: h.run.revision })), "accepted");
  } finally { await h.f.close(); }
});

async function continued() {
  const h = await record("pr");
  h.run.pullRequest = { revision: 1, headCommit: h.run.baseCommit!, pullRequestUrl: PULL_REQUEST, summary: "Opened for review.", reportedAt: minutesAgo(60), branch: h.run.branch };
  h.run.revision = 2; h.run.review!.revision = 2; h.member.revision = 2; h.stored.deliveryAttempt!.revision = 2;
  return h;
}
for (const end of ["a blocked report", "no report"]) test(`the owner can continue a delivery to an existing pull request after ${end}`, { timeout: 60_000 }, async () => {
  const h = await continued();
  try {
    if (end === "no report") {
      h.member.status = "running";
      await stepped(h);
      assert.match(h.run.reason ?? "", COMMAND);
    } else assert.equal(await ends(h, h.member, { kind: "blocked", summary: "The provider refused the push." }), undefined, "the host starts no replacement by itself");
    assert.deepEqual([h.run.status, h.run.deliveryRecovery, h.stored.halt], ["blocked", undefined, undefined], h.run.reason);
    const pullRequest = structuredClone(h.run.pullRequest), next = await replaced(h);
    assert.ok(next.prompt.includes(`This run continues its pull request ${PULL_REQUEST} on branch ${h.run.branch}`));
    assert.ok(next.prompt.includes(`the head it delivered to its pull request: ${JSON.stringify([h.run.baseCommit])}`));
    assert.deepEqual(h.run.pullRequest, pullRequest);
  } finally { await h.f.close(); }
});

test("a recorded pull request closes the owner's route when it holds this revision or cannot take the reviewed head", { timeout: 60_000 }, async () => {
  const h = await continued();
  try {
    await ends(h, h.member, { kind: "blocked", summary: "The provider refused the push." });
    const recorded = structuredClone(h.run.pullRequest!), base = h.run.baseCommit!;
    const sibling = git(h.run.workspace, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", `${base}^{tree}`, "-p", base, "-m", "A head outside the reviewed history");
    for (const [name, change] of Object.entries({
      "delivered at this revision": { revision: 2 }, "no recorded branch": { branch: undefined },
      "not a fast-forward": { headCommit: sibling }, "an unknown head": { headCommit: "f".repeat(40) },
    })) {
      h.run.pullRequest = { ...recorded, ...change };
      await refused(h, /^delivery-reconciliation-unavailable: .*recorded pull request/, name);
    }
    h.run.pullRequest = recorded;
    await replaced(h);
  } finally { await h.f.close(); }
});

for (const end of ["stall", "provider limit"]) for (const owner of ["standalone", "mission"]) test(`a ${owner} run names the owner's command after a delivery ${end} only when the route accepts it`, { timeout: 60_000 }, async () => {
  const h = await record("merge", owners[owner]!());
  try {
    Object.assign(h.member, { status: "running", startedAt: minutesAgo(50), lastActivityAt: minutesAgo(45) });
    const limit = { type: "signal", seq: 1, at: minutesAgo(5), data: { kind: "provider-limit", provider: "codex", limit: "usage", confidence: "corroborated", source: "hook", message: "Usage limit reached." } };
    let stopped = false;
    Object.assign(managerOf(h), {
      events: (_id: string, cursor: number) => ({ cursor: end === "stall" ? cursor : 1, events: end === "stall" || cursor >= 1 ? [] : [limit], more: false }),
      state: async () => ({ status: stopped ? "exited" : "running", seq: end === "stall" ? 0 : 1, attention: { state: "working", lastActivityAt: minutesAgo(45) } }),
      stopTeamSession: async () => { stopped = true; return { status: "exited", seq: end === "stall" ? 0 : 1 }; },
    });
    await stepped(h);
    assert.deepEqual([h.run.status, h.run.blockCode, h.stored.halt, h.member.status, h.member.report, stopped], ["blocked", "delivery-reconciliation-required", undefined, "stopped", undefined, true], h.run.reason);
    assert.match(h.run.reason ?? "", /Inspect the remote branch and PR before replacing/);
    if (owner === "standalone") { assert.match(h.run.reason ?? "", COMMAND); await replaced(h); return; }
    assert.doesNotMatch(h.run.reason ?? "", /reconcile-delivery/);
    await refused(h, /Only standalone teams can reconcile/);
  } finally { await h.f.close(); }
});

for (const [cause, failure, recorded] of [
  ["session could not be created", new Error("spawn failed"), false],
  ["launch the authority fence refused", new AuthorityFenceError("authority-unavailable", "The authority ledger is unavailable.", true), false],
  ["session could not be created", new Error("spawn failed"), true],
] as const) test(`a delivery agent whose ${cause} ${recorded ? "keeps the owner's route closed while a session record has no confirmed exit" : "opens the owner's route after two minutes"}`, { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    let created = false;
    const { meta } = managerOf(h);
    h.member.status = "queued"; delete h.member.startedAt; h.stored.deliveryAttempt = undefined;
    Object.assign(managerOf(h), {
      createTeamSession: async () => { created = recorded; throw failure; },
      meta: (id: string) => meta(created ? id : ""),
      ...(recorded ? { stopTeamSession: async () => ({ status: "unavailable", seq: 0 }) } : {}),
    });
    await stepped(h);
    assert.deepEqual([h.run.status, h.stored.deliveryAttempt?.memberId, h.member.startedAt, h.member.report], ["blocked", h.member.memberId, undefined, undefined], h.run.reason);
    if (!recorded) {
      assert.deepEqual([h.stored.halt, h.member.status], [undefined, "stopped"]);
      await refused(h, /Try again after \d{4}-/);
      await replaced(h);
      return;
    }
    h.run.lastActivityAt = minutesAgo(3);
    assert.equal(h.stored.halt, "block");
    assert.notEqual(h.member.status, "stopped");
    await refused(h, /no active halt/);
    h.stored.halt = undefined;
    await refused(h, /does not identify a stopped delivery agent/);
    h.member.status = "stopped";
    await refused(h, UNREAD, "the record says stopped, and the session has no confirmed exit");
  } finally { await h.f.close(); }
});

const inspection = (h: Harness, summary: string, pullRequestUrl = PULL_REQUEST): TeamReport => ({ kind: "delivery-reconciliation", headCommit: h.headCommit, repository: "example/app",
  branch: h.run.branch, baseHeadCommit: h.run.baseCommit!, disposition: "pull-request", remoteHeadCommit: h.headCommit, pullRequestUrl, summary });

test("a merge delivery that reports the open pull request twice is told to finish it, and the owner can start it again", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    const rule = new RegExp(`found pull request ${PULL_REQUEST} at this exact head.*While main is still at ${h.run.baseCommit}, do not report the "pull-request" disposition again.*Wait for the required checks on that exact head\\. If they pass and the pinned delivery policy allows the merge, merge that pull request with the pinned method and head guard, and report the "delivery" kind\\. Otherwise do not merge it, and report blocked`);
    const second = await ends(h, h.member, inspection(h, "The pull request is open and its checks still run."));
    assert.match(second?.contextFeedback ?? "", rule, h.run.reason);
    assert.equal(await ends(h, second!, inspection(h, "The pull request is still open.")), undefined);
    assert.deepEqual([h.run.status, h.run.blockCode, h.run.deliveryRecovery?.status, h.run.deliveryRecovery?.attempts], ["blocked", "delivery-reconciliation-required", "exhausted", 1], h.run.reason);
    assert.match(h.run.reason ?? "", /Then `infinite team reconcile-delivery [0-9a-f-]+ "TEXT"` starts another delivery agent/);
    assert.match((await replaced(h)).contextFeedback ?? "", rule);
  } finally { await h.f.close(); }
});

test("an inspection that the host refused keeps the owner's route closed", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    const second = await ends(h, h.member, inspection(h, "The pull request is open."));
    h.run.observedPullRequest = { revision: 1, headCommit: h.headCommit, pullRequestUrl: PULL_REQUEST, branch: h.run.branch, summary: "Observed.", reportedAt: minutesAgo(5) };
    Object.assign(second!, { status: "running", startedAt: minutesAgo(5), report: inspection(h, "Another pull request is open.", PULL_REQUEST.replace("7", "8")) });
    await stepped(h);
    assert.deepEqual([h.run.status, h.run.blockCode, h.stored.halt, second!.status], ["blocked", "delivery-pull-request-recorded", undefined, "stopped"], h.run.reason);
    await refused(h, /does not identify a stopped delivery agent/);
  } finally { await h.f.close(); }
});

for (const change of ["untracked file", "switched checkout"]) test(`an ended agent that left a ${change} keeps the owner's route closed until the clone is restored`, { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    Object.assign(h.member, { status: "stopped", report: undefined });
    Object.assign(h.run, { status: "blocked", blockCode: "missing-agent-report", lastActivityAt: minutesAgo(3) });
    const file = join(h.member.cwd, "merge-output.txt");
    if (change === "untracked file") writeFileSync(file, "partial output\n");
    else git(h.member.cwd, "checkout", "--detach", "HEAD~1");
    await refused(h, change === "untracked file" ? /merge-output\.txt/ : new RegExp(`HEAD changed from ${h.headCommit.slice(0, 12)}`));
    if (change === "untracked file") rmSync(file); else git(h.member.cwd, "checkout", "--detach", h.headCommit);
    assert.doesNotMatch((await replaced(h)).contextFeedback ?? "", /do not report the "pull-request" disposition again/);
  } finally { await h.f.close(); }
});

test("the event of a reported pull request does not say that it is open, and retention reads the old and the new event", { timeout: 60_000 }, async () => {
  const h = await record("pr");
  try {
    await ends(h, h.member, { kind: "pull-request", headCommit: h.headCommit, pullRequestUrl: PULL_REQUEST, summary: "Pull request 7 was already merged at the reviewed head." });
    assert.equal(h.run.status, "ready-for-review", h.run.reason);
    const event = h.run.events.findLast(item => item.text.includes("pull request for the reviewed commit"))!.text;
    assert.match(event, /did not read its state on GitHub.*if it is still open/);
    for (const text of [event, "The delivery agent reported an open pull request for the reviewed commit. Review and merge it on GitHub; the host refreshes the project after the merge."]) {
      const at = minutesAgo(90), stored = { run: { ...h.run, events: [{ at, text }, { at: minutesAgo(1), text: "Project checkpoint." }] } } as unknown as Stored;
      assert.equal(teamRetentionState(stored, () => minutesAgo(0)).statusAt, at, text);
    }
  } finally { await h.f.close(); }
});

const PAUSED = /requires a prepared team that is blocked, or paused before its delivery agent reported/;
const RESUME_NAMES_IT = new RegExp(`^team-reconciliation-required: The host recorded no report from the delivery agent before the stop\\. ${COMMAND.source}`);
const RESUME_REFUSES = /^team-reconciliation-required: This team requires workspace reconciliation\./;
for (const how of ["pause", "halt"]) test(`the owner can continue a delivery that the owner's ${how} stopped before its report`, { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    h.member.status = "running";
    const mark = { haltId: randomUUID(), reason: "Halted by the owner for this test." };
    if (how === "pause") await h.teams.pause(h.id, { requestId: randomUUID(), revision: 1 });
    else await h.teams.haltPause(mark, () => true);
    await refused(h, PAUSED, "its members are not confirmed stopped yet");
    assert.match(await code(h.teams.resume(h.id, { requestId: randomUUID(), revision: 1 })), /This team requires workspace reconciliation/, "the host has not read the journal yet");
    await internalsOf(h).step(h.stored);
    assert.deepEqual([h.run.status, h.stored.halt, h.member.status], ["paused", undefined, "stopped"], h.run.reason);
    await refused(h, how === "halt" ? PAUSED : /Try again after \d{4}-/);
    if (how === "halt") {
      h.run.lastActivityAt = minutesAgo(3);
      await refused(h, PAUSED, "the halt still holds the run");
      assert.match(await code(h.teams.resume(h.id, { requestId: randomUUID(), revision: 1 })), RESUME_REFUSES, "the route refuses the run while the halt holds it");
      const [outcome] = await h.teams.haltResume(mark.haltId, () => undefined, false);
      assert.equal(outcome?.result, "refused");
      assert.match(h.run.reason ?? "", COMMAND);
    }
    assert.match(await code(h.teams.resume(h.id, { requestId: randomUUID(), revision: 1 })), RESUME_NAMES_IT);
    h.stored.pending = { id: randomUUID(), kind: "result", revision: 1 };
    assert.match(await code(h.teams.resume(h.id, { requestId: randomUUID(), revision: 1 })), RESUME_REFUSES, "the route refuses a pending operation");
    h.stored.pending = undefined;
    await replaced(h);
    assert.equal(h.run.status, "delivering");
    assert.match(await code(h.teams.resume(h.id, { requestId: randomUUID(), revision: 1 })), RESUME_REFUSES, "the next delivery agent has not ended");
  } finally { await h.f.close(); }
});

test("each condition alone keeps the owner's route of a paused delivery closed", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    const paused = () => {
      Object.assign(h.run, { status: "paused", reason: undefined, lastActivityAt: minutesAgo(3) });
      Object.assign(h.member, { status: "stopped", report: undefined });
      Object.assign(h.stored, { halt: undefined, ownerHalt: undefined });
    };
    const reviewer = h.run.members.find(member => member.role === "reviewer")!;
    const conditions: [string, () => void, RegExp, (() => void)?][] = [
      ["a halt holds the run", () => { Object.assign(h.stored, { ownerHalt: { haltId: randomUUID(), reason: "Halted by the owner." } }); }, PAUSED],
      ["the stop is not finished", () => { h.stored.halt = "pause"; }, PAUSED],
      ["the delivery agent is not confirmed stopped", () => { h.member.status = "unavailable"; }, /does not identify a stopped delivery agent/],
      ["another member is not confirmed stopped", () => { reviewer.status = "unavailable"; }, /Every team member must be confirmed stopped/, () => { reviewer.status = "stopped"; }],
      ["the delivery agent reported", () => { h.member.report = { kind: "blocked", summary: "The push was refused." }; }, PAUSED],
      ["the two minutes have not passed", () => { h.run.lastActivityAt = minutesAgo(1); }, /Try again after \d{4}-/],
    ];
    for (const [name, apply, message, restore] of conditions) {
      paused(); apply();
      await refused(h, message, name);
      restore?.();
    }
    paused();
    await replaced(h);
  } finally { await h.f.close(); }
});

test("a pause after the delivery agent reported keeps its path", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    Object.assign(h.member, { status: "running", report: { kind: "blocked", summary: "The push was refused." } });
    await h.teams.pause(h.id, { requestId: randomUUID(), revision: 1 });
    await stepped(h);
    assert.deepEqual([h.run.status, h.stored.halt, h.member.status, h.member.report?.kind], ["paused", undefined, "stopped", "blocked"], h.run.reason);
    h.run.lastActivityAt = minutesAgo(3);
    await refused(h, /^delivery-reconciliation-unavailable/);
    assert.match(await code(h.teams.resume(h.id, { requestId: randomUUID(), revision: 1 })), RESUME_REFUSES);
  } finally { await h.f.close(); }
});

const blockedReport: TeamReport = { kind: "blocked", summary: "The push was refused." };
const finishedReport = (h: Harness): TeamReport => h.run.delivery?.mode === "merge" ? { kind: "delivery", headCommit: h.headCommit, mergeCommit: h.headCommit, pullRequestUrl: PULL_REQUEST, summary: "Merged pull request 7." }
  : { kind: "pull-request", headCommit: h.headCommit, pullRequestUrl: PULL_REQUEST, summary: "Opened pull request 7." };
const journaled = (h: Harness, report: TeamReport, at: { page?: 1 | 2; exit?: number; revision?: number } = {}) => {
  const event = { seq: at.page ?? 2, type: "team-report", at: minutesAgo(0), data: { requestId: randomUUID(), runId: h.id, memberId: h.member.memberId, revision: at.revision ?? 1, report } };
  Object.assign(managerOf(h), {
    events: (_id: string, cursor: number) => ({ cursor: cursor < 1 ? 1 : 2, events: event.seq === cursor + 1 ? [event] : [], more: cursor < 1 }),
    stopTeamSession: async () => ({ status: "exited", seq: at.exit ?? 2 }),
  });
};
const ended = (h: Harness, status: "paused" | "blocked") => {
  h.member.status = "stopped";
  h.run.status = status;
  internalsOf(h).save(h.stored);
  h.run.lastActivityAt = minutesAgo(3);
};

for (const [how, late] of [["pause", "blocked"], ["halt", "inspection"]] as const) test(`the owner can continue a delivery whose ${late} report the host had not read when the owner's ${how} arrived`, { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    journaled(h, late === "blocked" ? blockedReport : inspection(h, "The pull request is open."));
    h.member.status = "running";
    if (how === "pause") await h.teams.pause(h.id, { requestId: randomUUID(), revision: 1 });
    else await h.teams.haltPause({ haltId: randomUUID(), reason: "Halted by the owner for this test." }, () => true);
    await stepped(h);
    assert.deepEqual([h.run.status, h.stored.halt, h.member.status, h.member.report], ["paused", undefined, "stopped", undefined], h.run.reason);
    Object.assign(h.stored, { ownerHalt: undefined });
    assert.match(await code(h.teams.resume(h.id, { requestId: randomUUID(), revision: 1 })), RESUME_NAMES_IT);
    await refused(h, /Try again after \d{4}-/);
    assert.match((await replaced(h)).contextFeedback ?? "", /ended without a report\. The host does not know what it published.*Before any write or publication action, inspect the current remote branch, pull request, and CI state/s);
    assert.equal(h.member.report, undefined);
  } finally { await h.f.close(); }
});

for (const [status, mode, page] of [["paused", "merge", 2], ["blocked", "merge", 1], ["paused", "pr", 1]] as const) test(`the owner's route finds the finished ${mode} delivery of a ${status} run on page ${page} of the journal and stores nothing`, { timeout: 60_000 }, async () => {
  const h = await record(mode);
  try {
    journaled(h, finishedReport(h), { page });
    ended(h, status);
    await refused(h, FINISHED);
    await refused(h, FINISHED, "the second request reads the journal again");
    assert.equal(await code(h.teams.cancel(h.id, { requestId: randomUUID(), revision: 1 })), "accepted");
  } finally { await h.f.close(); }
});

test("the owner's route ignores a finished delivery of another revision", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    journaled(h, finishedReport(h), { revision: 2 });
    ended(h, "blocked");
    await replaced(h);
  } finally { await h.f.close(); }
});

test("a blocked report before a cut journal keeps the owner's route closed at every request", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    journaled(h, blockedReport, { exit: 3 });
    ended(h, "blocked");
    await refused(h, UNREAD);
    await refused(h, UNREAD, "the second request reads the journal again");
  } finally { await h.f.close(); }
});

test("the owner's route finds a finished delivery that arrived just before a provider-limit stop", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    journaled(h, finishedReport(h));
    const { events } = managerOf(h), limit = { type: "signal", seq: 1, at: minutesAgo(1), data: { kind: "provider-limit", provider: "codex", limit: "usage", confidence: "corroborated", source: "hook", message: "Usage limit reached." } };
    let stopped = false;
    Object.assign(h.member, { status: "running", startedAt: minutesAgo(5) });
    Object.assign(managerOf(h), {
      events: (id: string, cursor: number) => stopped ? events(id, cursor) : { cursor: 1, events: cursor < 1 ? [limit] : [], more: false },
      state: async () => ({ status: stopped ? "exited" : "running", seq: stopped ? 2 : 1, attention: { state: "working", lastActivityAt: minutesAgo(1) } }),
      stopTeamSession: async () => { stopped = true; return { status: "exited", seq: 2 }; },
    });
    await stepped(h);
    assert.deepEqual([h.run.status, h.run.blockCode, h.stored.halt, h.member.status, h.member.report], ["blocked", "delivery-reconciliation-required", undefined, "stopped", undefined], h.run.reason);
    await refused(h, FINISHED);
  } finally { await h.f.close(); }
});

test("a journal that the host cannot read up to the confirmed exit keeps the owner's route closed", { timeout: 90_000 }, async () => {
  const h = await record("merge");
  try {
    ended(h, "paused");
    const { events, stopTeamSession, meta } = managerOf(h), complete = { events, stopTeamSession, meta };
    const missing = () => { throw Object.assign(new Error("Session metadata is unavailable."), { code: "ENOENT" }); };
    for (const [name, broken] of Object.entries({
      "a damaged line": { events: () => { throw new Error("The journal line is damaged."); } },
      "a missing end": { stopTeamSession: async () => ({ status: "exited", seq: 1 }) },
      "an unconfirmed exit": { stopTeamSession: async () => ({ status: "unavailable", seq: 0 }) },
      "a refused stop": { stopTeamSession: async () => { throw new Error("The session cannot be controlled."); } },
      "a missing record of a session that started": { meta: missing, stopTeamSession: async () => missing() },
      "a report that does not parse": { events: () => ({ cursor: 0, events: [{ seq: 1, type: "team-report", at: minutesAgo(1), data: { report: "unknown" } }], more: false }) },
    })) {
      Object.assign(managerOf(h), complete, broken);
      await refused(h, UNREAD, name);
    }
    Object.assign(managerOf(h), complete);
    await replaced(h);
  } finally { await h.f.close(); }
});

for (const state of ["running", "refused by the owner's route"]) test(`the owner can cancel a delivery with a damaged journal line that is ${state}`, { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    managerOf(h).events = () => { throw new Error("The journal line is damaged."); };
    if (state === "running") h.member.status = "running";
    else {
      ended(h, "paused");
      await refused(h, UNREAD);
    }
    assert.equal(await code(h.teams.cancel(h.id, { requestId: randomUUID(), revision: 1 })), "accepted");
    await stepped(h);
    assert.deepEqual([h.run.status, h.stored.halt, h.member.status], ["cancelled", undefined, "stopped"], h.run.reason);
  } finally { await h.f.close(); }
});

for (const disposition of ["no-publication", "owned-branch"] as const) test(`the owner can continue a delivery to an existing pull request after a refused ${disposition} inspection, and the next report must name that pull request`, { timeout: 60_000 }, async () => {
  const h = await continued();
  try {
    const { pullRequestUrl: _url, remoteHeadCommit, ...found } = inspection(h, "The inspection found no open pull request.") as Extract<TeamReport, { kind: "delivery-reconciliation" }>;
    Object.assign(h.member, { status: "running", report: { ...found, disposition, ...(disposition === "owned-branch" ? { remoteHeadCommit } : {}) } });
    await stepped(h);
    assert.deepEqual([h.run.status, h.run.blockCode, h.stored.halt, h.member.status], ["blocked", "delivery-pull-request-recorded", undefined, "stopped"], h.run.reason);
    const next = await replaced(h), recorded = structuredClone(h.run.pullRequest);
    Object.assign(next, { status: "running", startedAt: minutesAgo(1), report: { kind: "pull-request", headCommit: h.headCommit, pullRequestUrl: PULL_REQUEST.replace("7", "8"), summary: "Opened another pull request." } });
    await stepped(h);
    assert.deepEqual([h.run.status, h.run.blockCode, h.run.pullRequest], ["blocked", "delivery-target-mismatch", recorded], h.run.reason);
    await refused(h, /does not identify a stopped delivery agent/, "a rejected report is not called a finished delivery");
  } finally { await h.f.close(); }
});

test("a closed audit gate keeps the owner's route closed, and the owner can continue after it opens", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    ended(h, "blocked");
    const { options } = h.teams as unknown as { options: { audit?: unknown } };
    options.audit = { gate: { allows: () => false } };
    await refused(h, /audit gate holds every delivery.*`infinite audit status`/);
    delete options.audit;
    await replaced(h);
  } finally { await h.f.close(); }
});

for (const [name, report] of [["an inspection", inspection], ["a blocked report", () => blockedReport]] as const) test(`${name} that arrives while the audit gate is closed starts one delivery agent by itself after the gate opens`, { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    const { options } = h.teams as unknown as { options: { audit?: unknown } }, before = h.run.members.length, answers: boolean[] = [];
    let asked = 0;
    options.audit = { gate: { allows: () => { asked++; return answers.shift() ?? false; } } };
    const steps = async (count: number) => { for (let index = 0; index < count; index++) {
      await internalsOf(h).step(h.stored);
      await waitFor(() => Promise.resolve(h.stored.pending), pending => !pending || Boolean(pending.failure), 20_000);
      await h.teams.idle();
    } };
    const { stopTeamSession } = managerOf(h);
    let stops = 0;
    managerOf(h).stopTeamSession = async sessionId => ({ ...await stopTeamSession(sessionId), ...(++stops === 1 ? { status: "running" } : {}) });
    Object.assign(h.member, { status: "reported", report: report(h, "The pull request is open and its checks still run.") });
    await steps(5);
    assert.ok(stops > 1, "the host asks again for a stop that was not confirmed");
    assert.deepEqual([h.run.status === "blocked", h.run.blockCode === "delivery-reconciliation-required", h.stored.halt, h.run.members.length, h.member.status],
      [false, false, undefined, before, report === inspection ? "reported" : "stopped"], h.run.reason);
    if (report === inspection) assert.match(h.run.reason ?? "", /until its audit gate is open.*starts by itself.*`infinite audit status`/);
    const file = join(h.f.host.config.stateDir, "teams", `${h.id}.sealed`), waiting = readFileSync(file, "utf8");
    await steps(2);
    assert.equal(readFileSync(file, "utf8"), waiting, "a waiting retry writes nothing");
    asked = 0; answers.push(true);
    await steps(1);
    assert.deepEqual([asked, h.run.members.length, h.run.status === "blocked"], [2, before, false], "the gate closed again before the agent was queued");
    delete options.audit;
    await steps(1);
    const next = latest(h);
    assert.deepEqual([h.run.members.length, next.role, next.status, h.stored.deliveryAttempt?.memberId, h.run.deliveryRecovery?.attempts, h.member.status, h.run.blockCode, h.run.reason],
      [before + 1, "delivery", "queued", next.memberId, 1, "stopped", undefined, undefined]);
  } finally { await h.f.close(); }
});

test("a delivery continued during a halt that did not pause it starts no session before the release", { timeout: 60_000 }, async () => {
  const h = await record("merge");
  try {
    Object.assign(h.member, { status: "stopped", report: undefined });
    h.run.status = "paused";
    const halted = { state: "halted" as const, scope: "host" as const, haltId: randomUUID(), at: Date.now() };
    let created = 0;
    managerOf(h).createTeamSession = async () => { created++; return { status: "running" }; };
    h.teams.useFuse({ check: () => halted, admit: launch => ({ ok: false, launchId: launch.launchId, halted }), release: () => undefined, started: () => undefined } satisfies FuseGate);
    const next = await replaced(h);
    await stepped(h);
    assert.deepEqual([created, next.status, h.run.reason], [0, "queued", "Halted by the owner for the whole host."]);
  } finally { await h.f.close(); }
});
