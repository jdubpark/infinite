import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ReadRequest, ReadResult, ReadStep } from "../packages/host/src/read-request.js";
import { readStepToScout, TeamReadPool, type ReadyReadStep } from "../packages/host/src/team-read-pool.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import { smallRun } from "./fixtures/team-prompt-run.js";

type Holder = Parameters<TeamReadPool["admit"]>[0];

function addMember(run: TeamRun, role: TeamMember["role"], taskId?: string) {
  const member: TeamMember = {
    runId: run.id, memberId: randomUUID(), revision: run.revision, role, taskId,
    sessionId: randomUUID(), title: role, status: "running", cwd: run.workspace, baseCommit: run.baseCommit,
    prompt: "", cursor: 0, stopRequestId: randomUUID(),
  };
  run.members.push(member);
  return member;
}

function fixture() {
  const stored: Holder = { run: smallRun({ status: "planning" }), prepared: true };
  const pm = addMember(stored.run, "project-manager");
  return { stored, pm, pool: new TeamReadPool() };
}

function read(id: string, more: Partial<ReadStep> = {}): ReadStep {
  return { id, title: id, instructions: `Read the ${id} contract`, output: "findings", ...more };
}

function request(steps: ReadStep[], concurrency?: number): ReadRequest {
  return { kind: "read", summary: "Inspect behavior", phases: [{ id: "inspect", steps }], concurrency };
}

function admit(pool: TeamReadPool, stored: Holder, member: TeamMember, body: ReadRequest, requestId = randomUUID()) {
  return pool.admit(stored, { requestId, requester: { role: member.role === "scout" ? "scout-lead" : "project-manager", memberId: member.memberId }, request: body });
}

function start(pool: TeamReadPool, stored: Holder, ready: ReadyReadStep) {
  const scout = addMember(stored.run, "scout", readStepToScout(ready).id);
  assert.equal(pool.markStarted(stored, ready.requestId, ready.step.id, scout.memberId).ok, true);
  return scout;
}

const finding: ReadResult = { kind: "read-result", partial: false, output: "findings", summary: "Verified boundaries",
  evidence: [{ source: "src/engine.ts", observation: "The engine reads the manifest." }] };

test("read admission authenticates the sender, refuses unsupported work and preserves the first request on replay", () => {
  const { stored, pm, pool } = fixture();
  const body = request([read("index")]);
  const req = randomUUID();
  const requester = { role: "project-manager" as const, memberId: pm.memberId };
  const invalid = [
    { body, memberId: randomUUID(), code: "not-granted" },
    { body: request([read("discarded", { instructions: ["fm2", "x".repeat(20)].join("_") })]), code: "not-granted" },
    { body, memberId: addMember(stored.run, "implementer").memberId, code: "not-granted" },
    { body: request([read("index", { agentProfileId: "unknown" })]), code: "unknown-profile" },
    { body: request([read("first"), read("second", { instructions: " Read the FIRST contract " })]), code: "repeated-step" },
    { body: request([read("index")], 4), code: "over-ceiling" },
    { body: request([read("index", { verify: true })]), code: "not-granted" },
    { body: request([read("external", { source: { refs: ["evidence:1"] } })]), code: "outside-off" },
  ];
  for (const entry of invalid) {
    const result = pool.admit(stored, { requestId: req, requester: { ...requester, memberId: entry.memberId ?? pm.memberId },
      request: entry.body, grant: { ...pool.grantFor(stored, pm.memberId), profiles: ["unknown"] }, allowanceLeft: 200 });
    assert.ok(!result.ok && result.code === "invalid-request" && result.errors.some(error => error.code === entry.code));
    assert.equal(stored.run.reads, undefined);
  }
  assert.ok(admit(pool, stored, pm, body, req).ok);
  const scout = start(pool, stored, pool.nextReadySteps(stored)[0]!);
  const replay = admit(new TeamReadPool(), structuredClone(stored), pm, body, req);
  assert.ok(replay.ok && !replay.changed);
  const conflict = admit(pool, stored, pm, request([read("different")]), req);
  assert.ok(!conflict.ok && conflict.code === "conflicting-admission");
  const duplicate = admit(pool, stored, pm, request([read("another-id", { instructions: "Read the index contract" })]));
  assert.ok(!duplicate.ok && duplicate.code === "invalid-request" && duplicate.errors[0]?.code === "duplicate-running");
  assert.equal(pool.nextReadySteps(stored).length, 0);
  stored.run.discovery = { revision: 1, summary: "Earlier discovery", tasks: [{ id: "old", title: "Old brief", instructions: "Explore the old task", status: "running" }] };
  const legacy = admit(pool, stored, pm, request([read("legacy", { instructions: "Explore the old task" })]));
  assert.ok(!legacy.ok && legacy.code === "invalid-request" && legacy.errors[0]?.duplicateOf === "old");
  assert.ok(pool.settleResult(stored, scout.memberId, finding, randomUUID()).ok);
  for (const name of ["second", "third"]) assert.ok(admit(pool, stored, addMember(stored.run, "project-manager"), request([read(name)])).ok);
  const fourth = admit(pool, stored, addMember(stored.run, "project-manager"), request([read("fourth")]));
  assert.ok(!fourth.ok && fourth.code === "invalid-request" && fourth.errors[0]?.code === "not-granted");
});

test("read settlement drops unsafe failure reasons and partial evidence before storing either step", () => {
  const { stored, pm, pool } = fixture();
  const text = ["fm2", "s".repeat(20)].join("_");
  assert.ok(admit(pool, stored, pm, request([read("blocked"), read("list", { output: "list" })], 2)).ok);
  const [blocked, list] = pool.nextReadySteps(stored);
  const scout = start(pool, stored, blocked!);
  start(pool, stored, list!);
  assert.ok(pool.failMemberStep(stored, scout.memberId, text));
  assert.ok(pool.settleStep(stored, list!.requestId, "list", "partial", randomUUID(), 0,
    { summary: "discarded-summary", evidence: [{ source: "source", observation: text }] }).ok);
  const settled = stored.run.reads!.requests[0]!;
  assert.equal(settled.status, "ended");
  for (const step of settled.phases[0]!.steps) {
    assert.deepEqual([step.status, step.output, step.items], ["failed", undefined, undefined]);
    assert.match(stored.readFindings![`${settled.id}:${step.id}`]!.reason!, /Remove credential-shaped text.*Sprite token/);
  }
  assert.ok(!JSON.stringify(stored).includes(text));
  assert.ok(!pool.formatFindingsFeedback(stored)!.includes("discarded-summary"));
});

test("list children receive the typed item after restart and repeated step names resolve to their own request", () => {
  const { stored, pm, pool } = fixture();
  const body = request([read("index", { output: "list" })]);
  body.phases.push({ id: "next", steps: [read("review", { forEach: { step: "index", maxItems: 2 } })] });
  assert.ok(admit(pool, stored, pm, body).ok);
  assert.ok(admit(pool, stored, pm, request([read("index", { instructions: "Check a different index", output: "locations" })])).ok);
  const [first, second] = pool.nextReadySteps(stored);
  const listMember = start(pool, stored, first!);
  const otherMember = start(pool, stored, second!);
  assert.notEqual(listMember.taskId, otherMember.taskId);
  assert.equal(pool.findScoutTask(stored, otherMember.taskId!)?.readOutput, "locations");
  assert.equal(pool.settleResult(stored, listMember.memberId, finding, randomUUID()).ok, false);
  const result: ReadResult = { kind: "read-result", output: "list", partial: true, summary: "Candidate modules",
    items: ["alpha", "beta", "gamma"].map(key => ({ key, title: key, source: `src/${key}.ts` })) };
  const output = randomUUID();
  assert.ok(pool.settleResult(stored, listMember.memberId, result, output).ok);
  const restarted = structuredClone(stored);
  const fresh = new TeamReadPool();
  const replay = fresh.settleResult(restarted, listMember.memberId, result, output);
  assert.ok(replay.ok && !replay.changed);
  const changed = fresh.settleResult(restarted, listMember.memberId, { ...result, summary: "Different" }, output);
  assert.ok(!changed.ok && changed.code === "conflicting-settle");
  const ready = fresh.nextReadySteps(restarted);
  const alternate = request([read("index", { instructions: "List another directory", output: "list" })]);
  alternate.phases.push(body.phases[1]!);
  const repeatedFanout = admit(fresh, restarted, pm, alternate);
  assert.ok(!repeatedFanout.ok && repeatedFanout.code === "invalid-request" && repeatedFanout.errors[0]?.duplicateOf === "review");
  assert.deepEqual(ready.map(item => item.item), result.items.slice(0, 2));
  for (const [i, next] of ready.entries()) {
    assert.match(readStepToScout(next).instructions, new RegExp(result.items[i]!.source));
    assert.equal(fresh.findScoutTask(restarted, readStepToScout(next).id)?.readOutput, "findings");
  }
  assert.equal(restarted.run.reads?.requests[0]?.phases[1]?.steps[0]?.forEach?.truncated, 1);
});

test("a lead funds one level and one return attempt, then releases unused reservation when its result settles", () => {
  const { stored, pm, pool } = fixture();
  assert.ok(admit(pool, stored, pm, request([read("coverage", { lead: { maxAttempts: 4 } })])).ok);
  const lead = start(pool, stored, pool.nextReadySteps(stored)[0]!);
  assert.equal(pool.grantFor(stored, pm.memberId).allowanceLeft, 35);
  assert.ok(!admit(pool, stored, lead, request([read("grandchildren", { lead: { maxAttempts: 1 } })])).ok);
  assert.ok(!admit(pool, stored, lead, request(["one", "two", "three", "four"].map(id => read(id)))).ok);
  assert.ok(admit(pool, stored, lead, request([read("edges")])).ok);
  lead.status = "stopped";
  assert.equal(pool.nextLeadResume(stored), undefined);
  const child = start(pool, stored, pool.nextReadySteps(stored)[0]!);
  assert.ok(!admit(pool, stored, child, request([read("escape")])).ok);
  assert.equal(pool.grantFor(stored, pm.memberId).allowanceLeft, 35);
  assert.ok(pool.settleResult(stored, child.memberId, finding, randomUUID()).ok);
  const restored = structuredClone(stored);
  const fresh = new TeamReadPool();
  const resume = fresh.nextLeadResume(restored);
  assert.ok(resume);
  assert.match(readStepToScout(resume).instructions, /Verified boundaries/);
  assert.ok(!readStepToScout(resume).readLead);
  const returning = start(fresh, restored, resume);
  assert.ok(!admit(fresh, restored, returning, request([read("another-batch")])).ok);
  assert.equal(fresh.nextLeadResume(restored), undefined);
  assert.equal(fresh.settleResult(restored, lead.memberId, finding, randomUUID()).ok, false);
  assert.ok(fresh.settleResult(restored, returning.memberId, finding, randomUUID()).ok);
  assert.equal(fresh.grantFor(restored, pm.memberId).allowanceLeft, 37);
});

function simulate(seed: number, mutation?: "allowance" | "concurrency" | "forget-refusal") {
  let { stored, pool, pm } = fixture();
  let random = seed;
  const pick = (size: number) => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return random % size;
  };
  const work = request(["alpha", "beta", "gamma", "delta", "epsilon", "zeta"].map(id => read(id)), 2);
  assert.ok(admit(pool, stored, pm, work).ok);
  const pending = new Set(work.phases[0]!.steps.map(step => step.id));
  const active = new Map<string, { id: string; attempts: number }>();
  let spent = 0, refused = 0;
  if (mutation === "allowance") stored.run.reads!.requests[0]!.phases[0]!.steps.pop();
  if (mutation === "concurrency") {
    for (const spec of Object.values(stored.readSpecs![stored.run.reads!.requests[0]!.id]!)) delete spec.requestConcurrency;
  }
  while (pending.size || active.size) {
    const ready = pool.nextReadySteps(stored);
    const allowance = pool.grantFor(stored, pm.memberId).allowanceLeft;
    assert.equal(allowance, 40 - spent - pending.size, "funded attempts and pending steps");
    assert.equal(ready.length, Math.min(2 - active.size, pending.size), "request concurrency");
    if (ready.length && (!active.size || pick(3) !== 0)) {
      const step = ready[pick(ready.length)]!;
      const member = start(pool, stored, step);
      active.set(step.step.id, { id: member.memberId, attempts: 1 });
      pending.delete(step.step.id);
      spent++;
    } else {
      const [step, member] = [...active][pick(active.size)]!;
      const retries = pool.canRetry(stored, member.id);
      assert.equal(retries, member.attempts < 2);
      if (retries && (!refused || pick(3) !== 0)) {
        const partial = pick(2) === 0;
        const result = pool.settleResult(stored, member.id, { ...finding, partial, summary: ["fm2", "a".repeat(20)].join("_") }, randomUUID());
        assert.ok(!result.ok && result.code === "invalid-result" && result.message.includes("Sprite token"));
        assert.equal(stored.readFindings?.[`${stored.run.reads!.requests[0]!.id}:${step}`], undefined);
        refused++;
        const replacement = addMember(stored.run, "scout");
        const requestId = stored.run.reads!.requests[0]!.id;
        assert.ok(pool.markStarted(stored, requestId, step, replacement.memberId).ok);
        assert.equal(pool.failMemberStep(stored, member.id, "Late first-attempt failure"), false);
        active.set(step, { id: replacement.memberId, attempts: 2 });
        spent++;
        stored = structuredClone(stored); pool = new TeamReadPool();
        if (mutation === "forget-refusal") pool.findMemberStep(stored.run, replacement.memberId)!.step.memberIds.shift();
        assert.equal(pool.canRetry(stored, replacement.memberId), false, "a refused result still costs an attempt after restart");
      } else {
        assert.ok(pool.failMemberStep(stored, member.id, "Read source unavailable"));
        active.delete(step);
      }
    }
    if (pick(3) === 0) { stored = structuredClone(stored); pool = new TeamReadPool(); }
  }
  assert.equal(pool.grantFor(stored, pm.memberId).allowanceLeft, 40 - spent);
}

test("seeded starts, retries, failures and restores preserve funded attempts and request concurrency", t => {
  t.diagnostic("read pool seeds 1 through 32");
  for (let seed = 1; seed <= 32; seed++) {
    try { simulate(seed); } catch (error) { assert.fail(`Read pool seed ${seed}: ${String(error)}`); }
  }
  assert.throws(() => simulate(1, "allowance"), /funded attempts and pending steps/);
  assert.throws(() => simulate(1, "concurrency"), /request concurrency/);
  assert.throws(() => simulate(1, "forget-refusal"), /a refused result still costs an attempt after restart/);
});
