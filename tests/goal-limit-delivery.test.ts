import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostProcesses, type CensusResult, type HostProcesses } from "../packages/host/src/process-census.js";
import type { SearchOperation } from "../packages/host/src/team-search-host.js";
import type { TeamMember } from "../packages/host/src/team-types.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import { ago, delivering, restarted, type Kind } from "./fixtures/goal-delivery-record.js";
import { deliveryInternals, endedSession } from "./fixtures/team-delivery-record.js";
import { waitFor } from "./helpers.js";
import { rand } from "./outcome-sim-script.js";

const KINDS = ["finite", "standing"] as const, FIRST = ["goal", "run"] as const;
const TEXT = "The branch is pushed and has no pull request. Open it.";
const REPORT = (headCommit: string) => ({ kind: "pull-request" as const, headCommit, pullRequestUrl: "https://github.com/example/app/pull/1", summary: "Opened the reviewed head for owner review." });
type Harness = ReturnType<typeof opened>;

function opened(h: Awaited<ReturnType<typeof delivering>>) {
  endedSession({ teams: h.teams, id: h.run.id, member: h.member });
  const inside = deliveryInternals(h.teams);
  return { ...h, inside, id: h.goal().id, runStep: () => inside.step(h.stored), agents: () => h.run.members.filter(member => member.role === "delivery"),
    save() { (h.goals as unknown as { save(stored: unknown): void }).save(h.held()); inside.save(h.stored); } };
}
async function record(kind: Kind) {
  const h = opened(await delivering(kind));
  h.save();
  await h.step();
  assert.deepEqual([h.goal().status, h.run.status], ["running", "delivering"]);
  return h;
}
function expire(h: Harness) {
  h.goal().deadlineAt = ago(0);
  h.run.goal!.deadlineAt = ago(0);
  h.save();
}
async function settle(h: Harness, first: (typeof FIRST)[number] = "goal") {
  for (let round = 0; round < 3; round++) for (const step of first === "goal" ? [h.step, h.runStep] : [h.runStep, h.step]) await step();
}
const seen = (h: Harness) => ({ goal: h.goal().status, run: h.run.status, limits: [h.goal().stopReason, h.run.stopReason], control: h.held().control, halt: h.stored.halt, pending: h.stored.pending,
  runs: h.runs(), active: h.goal().activeTeamId, agents: h.agents().map(member => member.status), attempt: h.stored.deliveryAttempt?.memberId });
function assertPaused(h: Harness) {
  assert.deepEqual(seen(h), { goal: "paused", run: "paused", limits: [undefined, undefined], control: undefined, halt: undefined, pending: undefined,
    runs: [h.run.id], active: h.run.id, agents: ["stopped"], attempt: h.member.memberId }, `goal: ${h.goal().reason} run: ${h.run.reason}`);
  assert.match(h.goal().reason ?? "", new RegExp(`\`infinite goal resume ${h.id} "TEXT"\` .*\`infinite goal extend ${h.id} MINUTES\``));
}
const pushCode = (h: Harness) => h.goals.statuses().find(goal => goal.id === h.id)?.reasonCode;
const answer = (action: Promise<unknown>) => action.then(() => "accepted", (error: { code?: string }) => error.code ?? String(error));
const namesExtend = (h: Harness) => new RegExp(`time limit has expired\\. Extend it with \`infinite goal extend ${h.id} MINUTES\``);
const refusedAtLimit = (h: Harness, extra: { text?: string } = {}) => assert.rejects(h.goals.resume(h.id, h.act(extra)), (error: TeamError) => {
  assert.equal(error.code, "goal-deadline");
  assert.match(error.message, namesExtend(h));
  return true;
});
async function prepared(h: Harness) {
  await waitFor(() => Promise.resolve(h.stored.pending), pending => pending === undefined || Boolean(pending.failure) || h.run.stopReason !== undefined, 20_000);
  await h.teams.idle();
}
function assertNextCycle(h: Harness, kind: Kind) {
  const [first, ...later] = h.goal().cycles;
  assert.deepEqual([first!.teamId, later.length], [h.run.id, kind === "finite" ? 0 : 1]);
  for (const next of later) assert.ok(Date.parse(next.startedAt) >= Date.parse(first!.finishedAt!) && Date.parse(h.goal().deadlineAt) > Date.now(), `first ended ${first!.finishedAt}, next started ${next.startedAt}, limit ${h.goal().deadlineAt}`);
}

for (const kind of KINDS) for (const first of FIRST)
test(`a ${kind} goal whose limit passes during a delivery pauses and goes on in the same run after an extension and the owner's text, when the ${first} sees the limit first`, { timeout: 120_000 }, async () => {
  const h = await record(kind);
  try {
    expire(h);
    await settle(h, first);
    assertPaused(h);
    assert.equal(pushCode(h), "time-limit");
    assert.equal(h.goal().events.filter(event => event.text.startsWith("The goal's time limit passed during its delivery")).length, 1);
    const quietSince = h.run.lastActivityAt = ago(3);
    h.save();
    for (const extra of [{}, { text: TEXT }]) {
      const before = structuredClone([h.held(), h.stored]);
      await refusedAtLimit(h, extra);
      assert.deepEqual([h.held(), h.stored], before, "a refused resume changes nothing");
    }
    await h.goals.extend(h.id, h.act({ minutes: 30 }));
    await settle(h, first);
    assertPaused(h);
    assert.ok(Date.parse(h.goal().deadlineAt) > Date.now());
    assert.equal(h.run.goal!.deadlineAt, h.goal().deadlineAt);
    assert.equal(h.run.lastActivityAt, quietSince, "an extension does not start the two minutes after the agent's end again");
    await h.goals.resume(h.id, h.act({ text: TEXT }));
    assert.equal(pushCode(h), undefined);
    await h.step();
    await prepared(h);
    await h.step();
    await h.step();
    const next = h.agents().at(-1)!;
    assert.deepEqual([h.goal().status, h.run.status, h.agents().length, h.stored.deliveryAttempt?.memberId, h.runs()], ["running", "delivering", 2, next.memberId, [h.run.id]], h.goal().reason);
    Object.assign(next, { status: "stopped", startedAt: ago(0), report: REPORT(h.headCommit) });
    h.inside.consume(h.stored, next);
    await prepared(h);
    await h.step();
    assert.equal(h.goal().cycles[0]!.status, "ready-for-review", h.run.reason);
    if (kind === "standing") assert.equal(h.goal().cycles[0]!.class, "reviewed");
  } finally { await h.close(); }
});

const sessionEnds = (h: Harness, ended: () => boolean) => Object.assign((h.teams as unknown as { manager: object }).manager,
  { stopTeamSession: async () => ({ status: ended() ? "exited" : "running", seq: 0, attention: { state: "idle" } }) });
for (const kind of KINDS) for (const at of ["records", "holds back until it has read the agent's Sprite", "has read before the agent's session ends"] as const)
test(`a ${kind} goal keeps the pull request whose report the host ${at} while its limit passes`, { timeout: 120_000 }, async () => {
  const h = await record(kind);
  let waits = at !== "records";
  try {
    Object.assign(h.member, { status: waits ? "reported" : "stopped", report: REPORT(h.headCommit) });
    if (!waits) h.inside.consume(h.stored, h.member);
    else if (at === "has read before the agent's session ends") sessionEnds(h, () => !waits);
    else {
      Object.assign(h.member, { sprite: { name: "held-sprite", cwd: "/work", scratch: "/scratch" } });
      Object.assign((h.teams as unknown as { memberWork: object }).memberWork, { holdsReport: () => waits });
    }
    assert.equal(h.stored.pending?.kind, waits ? undefined : "result");
    expire(h);
    if (waits) {
      await settle(h);
      assert.deepEqual([h.goal().status, h.run.status, h.run.stopReason, h.stored.pending, h.agents().length, h.stored.deliveryAttempt?.memberId],
        ["running", "delivering", undefined, undefined, 1, h.member.memberId], h.run.reason);
      waits = false;
      delete h.member.sprite;
    }
    await h.runStep();
    await prepared(h);
    await settle(h);
    assert.deepEqual([h.run.status, h.run.stopReason, h.run.pullRequest?.pullRequestUrl, h.stored.deliveryAttempt],
      ["ready-for-review", undefined, "https://github.com/example/app/pull/1", undefined], h.run.reason);
    assert.deepEqual([h.goal().status, h.goal().cycles[0]!.status], [kind === "finite" ? "limit-reached" : "running", "ready-for-review"], h.goal().reason);
    assertNextCycle(h, kind);
  } finally { await h.close(); }
});

for (const kind of KINDS)
test(`a ${kind} goal whose delivery agent asks for a repair after the limit ends its run and starts no repair round`, { timeout: 120_000 }, async () => {
  const h = await record(kind), events: string[] = [];
  Object.assign(h.teams, { emitWith: (_stored: unknown, event: string) => { events.push(event); } });
  const repairState = () => structuredClone({ round: h.run.round, review: h.run.review, checked: h.stored.checkHead, members: h.run.members.length });
  try {
    const before = repairState();
    assert.equal(before.review?.verdict, "approved");
    Object.assign(h.member, { status: "stopped", report: { kind: "delivery-repair", headCommit: h.headCommit, summary: "A required check failed on GitHub." } });
    h.inside.consume(h.stored, h.member);
    assert.equal(h.stored.pending?.kind, "result");
    expire(h);
    await prepared(h);
    assert.deepEqual([h.run.status, h.run.blockCode, h.run.stopReason, h.stored.pending, h.stored.deliveryAttempt], ["blocked", "goal-deadline", "deadline", undefined, undefined], h.run.reason);
    assert.deepEqual(repairState(), before);
    assert.equal(events.includes("repair.started"), false, events.join(" "));
    await settle(h);
    await settle(h);
    assertNextCycle(h, kind);
    assert.deepEqual([h.goal().status, h.goal().stopReason], kind === "finite" ? ["limit-reached", "deadline"] : ["running", undefined], h.goal().reason);
    if (kind === "standing") return;
    await h.goals.extend(h.id, h.act({ minutes: 30 }));
    assert.deepEqual([h.goal().status, h.goal().stopReason, Date.parse(h.goal().deadlineAt) > Date.now()], ["running", undefined, true], h.goal().reason);
  } finally { await h.close(); }
});

for (const kind of KINDS)
test(`a ${kind} goal keeps its run when the limit passes between any two looks at the clock in one step`, { timeout: 120_000 }, async t => {
  const h = await record(kind);
  let passes = 0, looks = 0;
  try {
    do {
      passes++;
      looks = 0;
      const limit = Date.now();
      h.goal().deadlineAt = h.run.goal!.deadlineAt = new Date(limit).toISOString();
      h.save();
      const clock = t.mock.method(Date, "now", () => ++looks < passes ? limit - 1 : limit);
      try { await h.step(); } finally { clock.mock.restore(); }
      assert.deepEqual([h.goal().status, h.goal().stopReason, h.held().control, h.goal().cycles[0]!.deadlineStop, h.goal().activeTeamId, h.run.status], ["running", undefined, undefined, undefined, h.run.id, "delivering"],
        `the limit passed at look ${passes} of ${looks}: ${h.goal().reason}`);
    } while (looks >= passes);
    assert.ok(passes > 2, `one step looked at the clock ${looks} times`);
  } finally { await h.close(); }
});

for (const kind of KINDS) for (const how of ["pause", "halt"] as const)
test(`a ${kind} goal that a ${how} stopped during its delivery keeps its run when the limit passes, and goes on after an extension and the owner's text`, { timeout: 120_000 }, async () => {
  const h = await record(kind), haltId = randomUUID();
  try {
    if (how === "pause") await h.goals.pause(h.id, h.act());
    else await h.goals.haltPause({ haltId, reason: "Halted by the owner for this test." }, () => true);
    await settle(h);
    expire(h);
    await settle(h);
    if (how === "halt") {
      assert.deepEqual([h.goal().status, h.run.status, h.runs()], ["paused", "paused", [h.run.id]], h.goal().reason);
      const [outcome] = await h.goals.haltResume(haltId, () => undefined, false);
      assert.equal(outcome?.result, "refused");
      assert.match(outcome.reason ?? "", namesExtend(h));
      await settle(h);
    }
    assertPaused(h);
    assert.equal(pushCode(h), undefined, "a pause by the owner sends no push for the limit");
    await refusedAtLimit(h, { text: TEXT });
    await h.goals.extend(h.id, h.act({ minutes: 30 }));
    h.run.lastActivityAt = ago(3);
    assert.equal(await answer(h.goals.resume(h.id, h.act({ text: TEXT }))), "accepted");
    await h.step();
    await prepared(h);
    assert.deepEqual([h.goal().status, h.agents().length, h.runs()], ["running", 2, [h.run.id]], h.goal().reason);
  } finally { await h.close(); }
});

for (const kind of KINDS)
test(`a paused ${kind} goal keeps the blocked run of its delivery through the limit, an extension and a restart, and starts no agent`, { timeout: 120_000 }, async () => {
  let h = await record(kind);
  const kept = () => ({ goal: h.goal().status, active: h.goal().activeTeamId, run: h.run.status, code: h.run.blockCode, reason: h.run.reason, limits: [h.goal().stopReason, h.run.stopReason],
    halt: h.stored.halt, attempt: h.stored.deliveryAttempt?.memberId, agents: h.agents().map(member => member.status), runs: h.runs(), push: pushCode(h) });
  try {
    const team = h.f.host.config.projects.find(project => project.id === h.run.projectId)!.team!, policy = team.delivery!;
    team.delivery = { ...policy, repository: "example/changed" };
    Object.assign(h.member, { status: "stopped", report: { kind: "blocked", summary: "The provider refused the publication, and nothing was published." } });
    h.inside.consume(h.stored, h.member);
    await h.goals.pause(h.id, h.act());
    await settle(h);
    const before = kept();
    assert.deepEqual([before.goal, before.active, before.run, before.halt, before.attempt], ["paused", h.run.id, "blocked", undefined, h.member.memberId], h.goal().reason);
    expire(h);
    await settle(h);
    assert.deepEqual(kept(), before, "the limit leaves the blocked run as it was");
    await refusedAtLimit(h, { text: TEXT });
    await h.goals.extend(h.id, h.act({ minutes: 30 }));
    await settle(h);
    assert.deepEqual(kept(), before, "the extension leaves the blocked run as it was");
    h = opened(await restarted(h, () => { team.delivery = policy; }));
    await settle(h);
    assert.deepEqual(kept(), before, "a restart after the extension leaves the blocked run as it was");
    for (const extra of [{}, { text: TEXT }]) await assert.rejects(h.goals.resume(h.id, h.act(extra)), (error: TeamError) => {
      assert.equal(error.code, "delivery-reconciliation-required");
      assert.match(error.message, new RegExp(`\`infinite goal cancel ${h.id}\` ends the goal`));
      return true;
    });
    assert.deepEqual(kept(), before);
  } finally { await h.close(); }
});

for (const kind of KINDS) for (const at of ["while the next delivery agent waits for the audit gate", "while the host records the inspection"] as const)
test(`a ${kind} goal whose limit passes ${at} pauses in place and goes on after an extension without a text`, { timeout: 120_000 }, async () => {
  const h = await record(kind), { options } = h.teams as unknown as { options: { audit?: unknown } }, attempts = () => h.run.deliveryRecovery?.attempts ?? 0;
  const both = async (count: number, done = () => false) => {
    for (let pass = 0; pass < count && !done(); pass++) { await h.step(); await h.runStep(); await prepared(h); }
  };
  try {
    Object.assign(h.member, { status: "reported", report: { kind: "delivery-reconciliation", headCommit: h.headCommit, repository: "example/app", branch: h.run.branch, baseHeadCommit: h.run.baseCommit,
      disposition: "no-publication", summary: "Neither the branch nor a pull request exists." } });
    if (at === "while the host records the inspection") {
      h.inside.consume(h.stored, h.member);
      assert.equal(h.stored.pending?.kind, "result");
    } else {
      options.audit = { gate: { allows: () => false } };
      await both(3);
    }
    expire(h);
    await prepared(h);
    await both(3);
    const held = () => assert.deepEqual([h.goal().status, h.run.status, h.goal().stopReason, h.run.stopReason, h.stored.pending, h.stored.halt, h.agents().length, attempts(), h.runs()],
      ["paused", "paused", undefined, undefined, undefined, undefined, 1, 0, [h.run.id]], h.goal().reason);
    held();
    assert.match(h.goal().reason ?? "", new RegExp(`\`infinite goal extend ${h.id} MINUTES\` and then \`infinite goal resume ${h.id}\``));
    assert.equal(pushCode(h), "time-limit");
    await refusedAtLimit(h);
    await h.goals.extend(h.id, h.act({ minutes: 30 }));
    await both(3);
    held();
    assert.equal(await answer(h.goals.resume(h.id, h.act())), "accepted");
    delete options.audit;
    await both(6, () => h.agents().length > 1);
    assert.deepEqual([h.goal().status, h.agents().length, attempts(), h.stored.deliveryAttempt?.memberId, h.runs()], ["running", 2, 1, h.agents().at(-1)!.memberId, [h.run.id]], h.run.reason);
  } finally { await h.close(); }
});

const WAITS = `const { existsSync, writeFileSync } = require("node:fs"), file = process.argv[1]; writeFileSync(file + ".started", ""); setInterval(() => { if (existsSync(file)) process.exit(0); }, 50);`;
const POSIX = { timeout: 120_000, skip: process.platform === "win32" && "process groups are POSIX" };
async function prepareAnother(h: Harness, file: string) {
  await h.goals.pause(h.id, h.act());
  await settle(h);
  h.run.lastActivityAt = ago(3);
  h.f.host.config.projects.find(project => project.id === h.run.projectId)!.team!.setup = { command: process.execPath, args: ["-e", WAITS, file] };
  assert.equal(await answer(h.goals.resume(h.id, h.act({ text: TEXT }))), "accepted");
  await h.step();
  await waitFor(() => Promise.resolve(existsSync(`${file}.started`)), Boolean, 30_000);
  assert.equal(h.stored.pending?.kind, "member");
}
const commandEnded = (h: Harness) => waitFor(() => Promise.resolve(h.inside.commands.has(h.run.id)), running => !running, 30_000);
async function settleUntil(h: Harness, done: () => boolean) {
  for (let pass = 0; pass < 100 && (pass < 3 || !done()); pass++) {
    await h.runStep();
    await h.step();
    await h.teams.idle();
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

for (const ends of ["is stopped by the pause", "succeeds before the run pauses", "succeeds although the run is paused"] as const)
test(`the preparation of another delivery agent does not pass the limit when it ${ends}`, POSIX, async () => {
  const h = await record("finite"), file = join(h.f.host.root, "delivery-setup");
  (h.teams as unknown as { options: { processes?: HostProcesses } }).options.processes = { ...hostProcesses, census: async () => ({ ok: true, findings: [] }) };
  try {
    await prepareAnother(h, file);
    expire(h);
    if (ends === "succeeds although the run is paused") h.inside.commands.set(h.run.id, new AbortController());
    if (ends !== "succeeds before the run pauses") await h.runStep();
    if (ends !== "is stopped by the pause") writeFileSync(file, "");
    await commandEnded(h);
    await settleUntil(h, () => !h.stored.pending && !h.stored.halt);
    assertPaused(h);
  } finally {
    writeFileSync(file, "");
    await h.close();
  }
});

const LOOKS: Record<"finds a live process" | "cannot tell", CensusResult> = { "finds a live process": { ok: true, findings: [{ pid: 4242, reason: "recorded-process" }] }, "cannot tell": { ok: false, problem: "the process table could not be read" } };
for (const [look, result] of Object.entries(LOOKS))
test(`a preparation that succeeds after the limit keeps its operation in the paused run while the process look ${look}`, POSIX, async () => {
  const h = await record("finite"), file = join(h.f.host.root, "delivery-setup"), live = result.ok;
  let census = result;
  (h.teams as unknown as { options: { processes?: HostProcesses } }).options.processes = { ...hostProcesses, census: async () => census };
  const state = () => (h.stored as { census?: { state: string } }).census?.state;
  try {
    await prepareAnother(h, file);
    expire(h);
    writeFileSync(file, "");
    await commandEnded(h);
    await settleUntil(h, () => state() !== undefined && !h.stored.halt);
    assert.deepEqual([state(), h.goal().status, h.run.status, h.stored.halt, h.stored.pending?.kind, h.stored.pending?.failure?.code, h.agents().map(member => member.status), h.stored.deliveryAttempt?.memberId],
      [live ? "running" : "unknown", "paused", "paused", undefined, "member", "preparation-interrupted", ["stopped"], h.member.memberId], h.run.reason);
    assert.match(h.stored.pending!.failure!.reason, /time limit/);
    assert.doesNotMatch(h.stored.pending!.failure!.reason, /restarted/);
    assert.match(h.run.reason ?? "", live ? /time limit/ : /`infinite team processes-ended RUN_ID`/);
    const statement = () => answer(h.teams.processesEnded(h.run.id, { requestId: randomUUID() }));
    if (live) {
      assert.equal(await statement(), "team-command-running");
      assert.equal(h.stored.pending?.kind, "member");
      census = { ok: true, findings: [] };
    }
    assert.equal(await statement(), "accepted");
    await settle(h);
    assertPaused(h);
  } finally {
    writeFileSync(file, "");
    await h.close();
  }
});

type Operations = { operation(stored: unknown, kind: string, perform: () => Promise<void>, complete: () => void, source?: TeamMember, workspace?: "member", search?: SearchOperation): void };
for (const kind of ["prepare", "result", "check", "gate", "permission review"] as const)
test(`a ${kind} operation that succeeds after the limit during a delivery gets no code of an interrupted preparation`, { timeout: 120_000 }, async () => {
  const h = await record("finite"), { operations } = h.teams as unknown as { operations: Operations }, review = kind === "permission review";
  const search: SearchOperation = { id: randomUUID(), taskId: "fixture-task", mode: "measure", baseCommit: h.headCommit, command: "0".repeat(64), criterionId: "fixture-criterion", effect: "gate",
    verificationId: randomUUID(), commit: h.headCommit, objectiveVersion: 1, recordDigest: "0".repeat(64), pinDigest: "0".repeat(64) };
  let finish = () => {}, recorded = false;
  const work = new Promise<void>(resolve => { finish = resolve; });
  try {
    operations.operation(h.stored, review ? "member" : kind, () => work, () => { recorded = true; }, review ? { ...h.member, memberId: randomUUID(), role: "permission-coordinator" } : undefined, "member",
      kind === "gate" ? search : undefined);
    expire(h);
    finish();
    await commandEnded(h);
    await h.teams.idle();
    assert.deepEqual([h.stored.pending?.kind, h.stored.pending?.failure, recorded, h.run.status, h.stored.deliveryAttempt?.memberId, h.agents().length],
      [review ? "member" : kind, undefined, false, "paused", h.member.memberId, 1], h.run.reason);
  } finally {
    finish();
    await h.close();
  }
});

for (const kind of KINDS) for (const saved of FIRST)
test(`a ${kind} goal whose host stops at the limit after only the ${saved} saved its pause is the same paused goal after the restart`, { timeout: 120_000 }, async () => {
  let h = await record(kind);
  try {
    expire(h);
    const file = join(h.f.host.config.stateDir, "teams", `${h.run.id}.sealed`), before = readFileSync(file);
    await h.runStep();
    assert.equal(h.run.status, "paused", h.run.reason);
    if (saved === "goal") {
      await h.step();
      assert.equal(h.goal().status, "paused", h.goal().reason);
    }
    h = opened(await restarted(h, () => { if (saved === "goal") writeFileSync(file, before); }));
    assert.deepEqual([h.goal().status, h.run.status], saved === "goal" ? ["paused", "delivering"] : ["running", "paused"]);
    await settle(h, saved);
    assertPaused(h);
  } finally { await h.close(); }
});

const SENT = ["before the run sees the limit", "after the run paused and before the goal sees it", "after both paused"] as const;
for (const kind of KINDS) for (const sent of SENT) for (const stops of [false, true])
test(`the owner's cancel of a ${kind} goal ends it at the limit when it is sent ${sent}${stops ? " and the host then stops" : ""}`, { timeout: 120_000 }, async () => {
  let h = await record(kind);
  try {
    if (sent !== SENT[0]) {
      expire(h);
      await h.runStep();
      assert.equal(h.run.status, "paused", h.run.reason);
    }
    if (sent === SENT[2]) await settle(h);
    assert.equal(h.goal().status, sent === SENT[2] ? "paused" : "running", h.goal().reason);
    await h.goals.cancel(h.id, h.act());
    if (sent === SENT[0]) {
      expire(h);
      await h.runStep();
      assert.equal(h.run.status, "paused", h.run.reason);
    }
    if (stops) h = opened(await restarted(h));
    await settle(h, "run");
    assert.deepEqual([h.goal().status, h.held().control, h.run.status, h.stored.halt, h.agents().map(member => member.status), h.runs()], ["cancelled", undefined, "cancelled", undefined, ["stopped"], [h.run.id]], h.goal().reason);
  } finally { await h.close(); }
});

for (const kind of KINDS) for (const refused of ["a resume", "a halt release"] as const)
test(`the owner can cancel a ${kind} goal right after ${refused} was refused at its limit`, { timeout: 120_000 }, async () => {
  const h = await record(kind), haltId = randomUUID();
  try {
    if (refused === "a halt release") {
      await h.goals.haltPause({ haltId, reason: "Halted by the owner for this test." }, () => true);
      await settle(h);
    }
    expire(h);
    await settle(h);
    if (refused === "a resume") await refusedAtLimit(h, { text: TEXT });
    else assert.equal((await h.goals.haltResume(haltId, () => undefined, false))[0]?.result, "refused");
    assert.equal(h.goal().status, "paused", h.goal().reason);
    assert.equal(await answer(h.goals.cancel(h.id, h.act())), "accepted");
    await settle(h);
    assert.deepEqual([h.goal().status, h.held().control, h.run.status, h.stored.halt, h.agents().map(member => member.status), h.runs()], ["cancelled", undefined, "cancelled", undefined, ["stopped"], [h.run.id]], h.goal().reason);
  } finally { await h.close(); }
});

for (const kind of KINDS)
test(`the limit of a ${kind} goal without an open delivery still ends its run`, { timeout: 120_000 }, async () => {
  const h = await record(kind);
  try {
    delete h.stored.deliveryAttempt;
    h.run.status = "planning";
    expire(h);
    await settle(h);
    assert.deepEqual([h.goal().status, h.run.status, h.goal().activeTeamId], [kind === "finite" ? "limit-reached" : "running", "cancelled", h.runs()[1]], h.goal().reason);
    assertNextCycle(h, kind);
  } finally { await h.close(); }
});

test("the owner's extension policy still moves the limit while the delivery agent works", { timeout: 120_000 }, async () => {
  const h = await record("finite"), { manager } = h.teams as unknown as { manager: object };
  try {
    Object.assign(manager, { state: async () => ({ status: "running", seq: 0, attention: { state: "working", lastActivityAt: ago(0) } }) });
    Object.assign(h.run.goal!, { extendMinutes: 30, ceilingAt: ago(-120) });
    expire(h);
    await h.runStep();
    await h.step();
    assert.deepEqual([h.goal().status, h.run.status, h.run.stopReason], ["running", "delivering", undefined], h.run.reason);
    assert.ok(Date.parse(h.goal().deadlineAt) > Date.now());
  } finally { await h.close(); }
});

const ONLY = process.env.GOAL_LIMIT_SIM_SEED, SEEDS = ONLY === undefined ? Array.from({ length: 16 }, (_, index) => index + 1) : [Number(ONLY)];
type Counts = Record<string, number>;
type Fault = "set-stop-reason" | "stop-the-recording" | "forget-the-attempt" | "resume-at-the-limit";

async function simulateLimit(seed: number, counts: Counts = {}, fault?: Fault) {
  const random = rand(seed);
  let h = await record(random.pick(KINDS)), current = h.member, agents = 1, step = 0, end: "cancelled" | "recorded" | undefined;
  const count = (name: string) => { counts[name] = (counts[name] ?? 0) + 1; };
  const check = (invariant: string, holds: boolean, said = "") => assert.ok(holds, `seed=${seed} step=${step} invariant=${invariant} ${said} ${JSON.stringify(seen(h))} goal: ${h.goal().reason} run: ${h.run.reason}`);
  const late = () => Date.now() >= Date.parse(h.goal().deadlineAt);
  const attach = () => {
    const teams = h.teams as unknown as { manager: object; assertBudget(run: unknown, adding?: boolean): void; hasDeliveryAttempt(id: string): boolean; block(stored: unknown, error: unknown): void };
    endedSession({ teams: h.teams, id: h.run.id, member: current });
    Object.assign(teams.manager, { state: async () => ({ status: "running", seq: 0, attention: { state: "working" } }) });
    if (fault === "forget-the-attempt") teams.hasDeliveryAttempt = () => false;
    if (fault === "set-stop-reason") {
      const assertBudget = teams.assertBudget.bind(teams);
      teams.assertBudget = (run, adding) => { try { assertBudget(run, adding); } catch (error) { h.run.stopReason = "deadline"; throw error; } };
    }
  };
  const runStep = async () => {
    if (fault === "stop-the-recording" && (h.stored.pending || current.report) && late()) (h.teams as unknown as { block(stored: unknown, error: unknown): void }).block(h.stored, new TeamError(409, "goal-deadline", "The goal reached its deadline."));
    await h.runStep();
  };
  const extend = async () => {
    const pending = h.held().control !== undefined, active = h.run.lastActivityAt, said = await answer(h.goals.extend(h.id, h.act({ minutes: 30 })));
    check("extension", said === (pending ? "goal-control-pending" : "accepted") && (pending || !late()), said);
    check("extension-is-no-activity", h.run.lastActivityAt === active, `${active} became ${h.run.lastActivityAt}`);
    if (!pending) count("extend");
  };
  const resume = async (extra: { text?: string }) => {
    h.run.lastActivityAt = ago(3);
    h.save();
    const expired = late(), { status, deadlineAt } = h.goal(), before = structuredClone([h.held(), h.stored]);
    if (fault === "resume-at-the-limit") h.goal().deadlineAt = ago(-30);
    const said = await answer(h.goals.resume(h.id, h.act(extra)));
    if (fault === "resume-at-the-limit") h.goal().deadlineAt = deadlineAt;
    if (status === "paused" && expired) { check("refused-at-the-limit", said === "goal-deadline", said); count("resume:at-the-limit"); }
    if (said !== "accepted") { assert.deepEqual([h.held(), h.stored], before, `seed=${seed} step=${step} invariant=refusal-changes-nothing ${said}`); return said; }
    check("owner-text", extra.text !== undefined);
    await h.step();
    await prepared(h);
    agents++;
    current = h.agents().at(-1)!;
    Object.assign(current, { status: "running", startedAt: ago(0), lastActivityAt: ago(0) });
    h.save();
    attach();
    count("resume:accepted");
    return said;
  };
  const invariants = () => {
    check("one-run", h.runs().length === 1 && h.runs()[0] === h.run.id);
    check("no-stop-reason", h.goal().stopReason === undefined && h.run.stopReason === undefined);
    check("goal-kept", ["running", "paused"].includes(h.goal().status) && h.goal().activeTeamId === h.run.id);
    check("run-kept", ["delivering", "paused"].includes(h.run.status));
    check("owner-only", h.agents().length === agents && h.stored.deliveryAttempt?.memberId === current.memberId);
  };
  try {
    attach();
    for (step = 1; step <= 40 && !end; step++) {
      const roll = random.next();
      if (roll < 0.28) await h.step();
      else if (roll < 0.56) await runStep();
      else if (roll < 0.7) { if (!late()) { count(`limit:${h.goal().status}`); expire(h); } }
      else if (roll < 0.75) { if (h.goal().status === "running" && await answer(h.goals.pause(h.id, h.act())) === "accepted") count("pause"); }
      else if (roll < 0.81) { if (late()) await extend(); }
      else if (roll < 0.91) await resume(random.chance(0.7) ? { text: TEXT } : {});
      else if (roll < 0.95) {
        const { memberId } = current;
        h = opened(await restarted(h));
        current = h.agents().find(member => member.memberId === memberId)!;
        attach();
        count("restart");
      } else if (roll < 0.97) {
        const sent = late() ? "at-the-limit" : "before-the-limit";
        if (await answer(h.goals.cancel(h.id, h.act())) !== "accepted") continue;
        await settle(h, random.pick(FIRST));
        check("cancel-wins", h.goal().status === "cancelled" && h.run.status === "cancelled" && h.runs().length === 1);
        count(`cancel:${sent}`);
        end = "cancelled";
      } else if (!late() && h.goal().status === "running" && h.run.status === "delivering") {
        const held = random.chance(0.7);
        Object.assign(current, { status: held ? "reported" : "stopped", report: REPORT(h.headCommit) });
        if (held) sessionEnds(h, () => false);
        else h.inside.consume(h.stored, current);
        expire(h);
        if (held) {
          await runStep();
          check("report-recorded", h.run.status === "delivering" && h.stored.deliveryAttempt?.memberId === current.memberId);
          sessionEnds(h, () => true);
        }
        await runStep();
        await prepared(h);
        check("no-stop-reason", h.run.stopReason === undefined);
        check("report-recorded", h.run.status === "ready-for-review" && h.run.pullRequest !== undefined && h.stored.deliveryAttempt === undefined);
        count(held ? "limit:held-report" : "limit:recording");
        end = "recorded";
      }
      if (!end) invariants();
    }
    if (end) return;
    if (!late()) expire(h);
    await settle(h, random.pick(FIRST));
    check("paused-at-the-limit", h.goal().status === "paused" && h.run.status === "paused" && !h.stored.halt && !h.held().control);
    await extend();
    check("goes-on", await resume({ text: TEXT }) === "accepted" && h.goal().status === "running" && h.run.status === "delivering");
    invariants();
    count("goes-on");
  } finally { await h.close(); }
}

const LIMIT_FLOORS: Readonly<Record<string, number>> = {
  "limit:running": 8, "limit:paused": 1, "limit:recording": 1, "limit:held-report": 1, "resume:at-the-limit": 7, "resume:accepted": 4,
  "cancel:at-the-limit": 2, "extend": 8, "goes-on": 2, "pause": 2, "restart": 10,
};

test("seeded goals keep their run, their report and the owner's choice when the time limit passes during a delivery", { timeout: 600_000 }, async t => {
  const counts: Counts = {};
  t.diagnostic(`goal limit seeds ${SEEDS.join(",")} (GOAL_LIMIT_SIM_SEED replays one)`);
  for (const seed of SEEDS) await simulateLimit(seed, counts);
  t.diagnostic(`goal limit coverage ${JSON.stringify(counts)}`);
  if (ONLY !== undefined) return;
  for (const [name, floor] of Object.entries(LIMIT_FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
  }
});

for (const [fault, invariant] of [["set-stop-reason", "no-stop-reason"], ["stop-the-recording", "report-recorded"], ["forget-the-attempt", "run-kept"], ["resume-at-the-limit", "refused-at-the-limit"]] as const satisfies readonly (readonly [Fault, string])[])
test(`the goal limit simulator catches ${fault} through ${invariant}`, { timeout: 600_000, skip: ONLY !== undefined && "GOAL_LIMIT_SIM_SEED replays one seed" }, async () => {
  for (const seed of SEEDS) {
    const caught = await simulateLimit(seed, {}, fault).then(() => undefined, (error: unknown) => String(error));
    if (caught === undefined) continue;
    assert.match(caught, new RegExp(`invariant=${invariant} `));
    return;
  }
  assert.fail(`none of ${SEEDS.length} seeds caught ${fault}`);
});
