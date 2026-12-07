import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TeamMember, TeamReport } from "../packages/host/src/team-types.js";
import type { Stored, TeamServiceOptions } from "../packages/host/src/teams.js";
import type { ReadRequest } from "../packages/host/src/read-request.js";
import { memberEntryId, memberEntryPostSchema } from "../packages/host/src/evidence/member-entry.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";

function openPool(otherReaders: readonly number[] = []) {
  const f = schedulerFixture();
  f.config.projects[0]!.team = { checks: [] };
  f.config.teams!.stallMinutes = 60;
  f.run.parallelismCeiling = 1;
  f.run.headCommit = f.run.baseCommit;
  f.run.goal = {
    id: randomUUID(), revision: 1, cycle: 1, successCriteria: "Inspect each candidate", nonGoals: [],
    allowedPaths: ["."], evidence: [], previousWork: [], deadlineAt: new Date(Date.now() + 300000).toISOString(), maxMembers: 2,
  };
  const neighbors = otherReaders.map(count => {
    const id = randomUUID();
    const members: TeamMember[] = Array.from({ length: count }, () => ({
      ...f.run.members[0]!, role: "scout", memberId: randomUUID(), sessionId: randomUUID(), runId: id,
    }));
    f.writeRecord("team", id, { run: { ...f.run, id, members }, prepared: true, fingerprint: "neighbor", receipts: {} });
    return id;
  });
  if (neighbors.length) f.config.maxSessions = 24;
  f.writeTeam();
  const teams = f.openTeam();
  const scheduler = teams as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
  const stored = scheduler.record(f.run.id);
  const tick = async () => {
    await scheduler.step(stored);
    await waitFor(async () => !stored.pending || stored.run.status === "blocked", Boolean, 30000);
    assert.notEqual(stored.run.status, "blocked", stored.run.reason);
  };
  const report = (member: TeamMember, report: TeamReport) =>
    f.report(member.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: member.memberId, revision: member.revision, report });
  const nextReader = async () => waitFor(async () => {
    await tick();
    return stored.run.members.find(member => member.role === "scout" && member.status === "running");
  }, Boolean);
  const close = async () => { await teams.close(); await teams.idle(); f.close(); };
  return { f, teams, stored, neighbors: neighbors.map(id => scheduler.record(id).run), tick, report, nextReader, close };
}

const readFiles: ReadRequest = { kind: "read", summary: "Check the candidate files", concurrency: 3, phases: [
  { id: "enumerate", steps: [{ id: "files", title: "List candidates", instructions: "List the candidate files.", output: "list" }] },
  { id: "inspect", steps: ["exports", "imports", "tests"].map(id => ({
    id, title: id, instructions: `Inspect the candidate's ${id}.`, output: "findings", forEach: { step: "files", maxItems: 13 },
  })) },
] };
const smallRead: ReadRequest = { kind: "read", summary: "Inspect the source", phases: [
  { id: "inspect", steps: [{ id: "one", title: "Read source", instructions: "Inspect the source file.", output: "findings", effort: "small" }] },
] };

test("the service executes forty reads through the fuse with a one-writer limit and two coordinator attempts", { timeout: 180000 }, async () => {
  const { f, teams, stored, report, nextReader, tick, close } = openPool();
  try {
    const admitted: string[] = [];
    let hold = true;
    teams.useFuse({
      check: () => ({ state: "closed" }),
      admit: launch => {
        if (hold) return { ok: false, launchId: launch.launchId, open: { state: "open", scope: "host", cause: "launch-rate", ownerClose: false } };
        admitted.push(launch.launchId);
        return { ok: true, launchId: launch.launchId };
      },
      release() {}, started() {},
    });
    report(stored.run.members[0]!, readFiles);
    await tick(); await tick(); await tick();
    assert.equal(f.launches.length, 0);
    assert.equal(stored.run.reads?.requests.length, 1);
    hold = false;
    const producer = await nextReader();
    assert.ok(producer);
    const items = Array.from({ length: 13 }, (_, i) => ({ key: `candidate-${i}`, title: `File ${i}`, source: `src/file-${i}.ts` }));
    report(producer, { kind: "read-result", output: "list", partial: false, items, summary: "Found thirteen candidates." });
    const reported = new Set<string>();
    const assignments = new Set<string>();
    let peak = 0;
    for (let ticks = 0; ticks < 200 && !stored.run.members[1 + 40]; ticks++) {
      await tick();
      const running = stored.run.members.filter(member => member.role === "scout" && member.status === "running");
      peak = Math.max(peak, running.length);
      assert.ok(peak <= 3, "the request exceeded its concurrency");
      if (running.length < 3 && reported.size + running.length < 39) continue;
      for (const reader of running) {
        if (reported.has(reader.memberId)) continue;
        const found = items.filter(item => reader.prompt.includes(item.source));
        assert.equal(found.length, 1, "a child must receive its assigned list value");
        const step = readFiles.phases[1]!.steps.find(step => reader.prompt.includes(step.instructions));
        assert.ok(step);
        assignments.add(`${step.id}:${found[0]!.key}`);
        report(reader, { kind: "read-result", output: "findings", partial: false, summary: "Checked this candidate.",
          evidence: [{ source: found[0]!.source, observation: "The candidate was inspected." }] });
        reported.add(reader.memberId);
      }
    }
    assert.equal(peak, 3);
    assert.equal(assignments.size, 39);
    assert.equal(stored.run.members.filter(member => member.role === "scout").length, 40);
    assert.equal(stored.run.reads?.requests[0]?.status, "ended");
    const planner = stored.run.members.at(-1)!;
    assert.equal(planner.role, "project-manager");
    await tick();
    assert.equal(planner.status, "running");
    assert.equal(admitted.length, 41);
    assert.deepEqual(f.launches.map(launch => launch.requestId), admitted);
  } finally { await close(); }
});

test("readers on other runs hold the host's slots until a session stops", async () => {
  const { f, stored, neighbors, report, tick, nextReader, close } = openPool([6, 6]);
  try {
    report(stored.run.members[0]!, smallRead);
    await tick(); await tick(); await tick();
    assert.equal(stored.run.members.find(member => member.role === "scout")?.status, "queued");
    assert.equal(f.launches.length, 0);
    neighbors[1]!.members[0]!.status = "stopped";
    assert.ok(await nextReader());
    assert.equal(f.launches.length, 1);
  } finally { await close(); }
});

test("a stalled scout uses its funded retry with the normal member budget full and leaves its sibling runnable", async () => {
  const { f, stored, report, nextReader, tick, close } = openPool();
  try {
    stored.run.goal!.maxMembers = 1;
    const first = smallRead.phases[0]!.steps[0]!;
    report(stored.run.members[0]!, { ...smallRead, concurrency: 1, phases: [{ id: "inspect", steps: [
      first, { ...first, id: "two", title: "Check callers", instructions: "Read the call sites." },
    ] }] });
    const original = await nextReader();
    assert.ok(original);
    f.config.teams!.stallMinutes = 5;
    await tick();
    assert.equal(original.status, "stopped");
    const replacement = await nextReader();
    assert.ok(replacement);
    assert.equal(replacement.stalledSourceMemberId, original.memberId);
    assert.equal(replacement.taskId, original.taskId);
    await tick();
    const steps = stored.run.reads!.requests[0]!.phases[0]!.steps;
    assert.equal(steps[0]!.status, "failed");
    assert.deepEqual(steps[0]!.memberIds, [original.memberId, replacement.memberId]);
    assert.equal(stored.run.stopReason, undefined);
    const sibling = await nextReader();
    assert.ok(sibling);
    assert.notEqual(sibling.taskId, original.taskId);
  } finally { await close(); }
});

test("a scout runs in a detached clone and cannot integrate changes or submit delivery", async () => {
  for (const attempt of ["edit", "delivery"] as const) {
    const { f, stored, report, nextReader, tick, close } = openPool();
    try {
      report(stored.run.members[0]!, smallRead);
      const reader = await nextReader();
      assert.ok(reader);
      const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      assert.notEqual(reader.cwd, stored.run.workspace);
      assert.equal(git(reader.cwd, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
      assert.equal(git(reader.cwd, "remote"), "");
      if (attempt === "edit") {
        writeFileSync(join(reader.cwd, "unexpected.txt"), "A scout edit");
        report(reader, { kind: "findings", summary: "I read the code.", evidence: [{ source: "source", observation: "Checked." }] });
      } else {
        report(reader, { kind: "delivery", summary: "Claimed delivery", mergeCommit: f.run.baseCommit!, headCommit: f.run.baseCommit!, pullRequestUrl: "https://example.invalid/pull/1" });
      }
      await tick();
      assert.equal(stored.run.reads?.requests[0]?.phases[0]?.steps[0]?.status, "failed");
      assert.equal(stored.run.deliveryReceipt, undefined);
      assert.equal(git(stored.run.workspace, "rev-parse", "HEAD"), f.run.baseCommit);
      assert.equal(existsSync(join(stored.run.workspace, "unexpected.txt")), false);
    } finally { await close(); }
  }
});

test("a small scout stops at its cap and returns findings from its journal after restart", async () => {
  const { f, teams, stored, report, nextReader, close } = openPool();
  try {
    stored.run.blackboard = { tools: true };
    report(stored.run.members[0]!, smallRead);
    const reader = await nextReader();
    assert.ok(reader);
    assert.match(reader.prompt, /12 turns and 8 minutes/);
    const evidence = { source: "src/module.ts", observation: "The exported function has two callers." };
    const entry = memberEntryPostSchema.parse({ kind: "finding", summary: "Two callers", body: { items: [evidence] } });
    const requestId = memberEntryId(reader, entry);
    f.post(reader.sessionId, "team-entry", { op: "post", runId: f.run.id, memberId: reader.memberId, revision: reader.revision,
      requestId, entry });
    await teams.close(); await teams.idle();
    const clock: TeamServiceOptions = { now: () => Date.now() + 11 * 60000 };
    const restarted = f.openTeam(clock);
    const scheduler = restarted as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
    const resumed = scheduler.record(f.run.id);
    await scheduler.step(resumed);
    await waitFor(async () => !resumed.pending, Boolean);
    const step = resumed.run.reads?.requests[0]?.phases[0]?.steps[0];
    assert.equal(step?.status, "partial");
    assert.equal(step?.memberIds.length, 1);
    assert.equal(step?.output, requestId);
    assert.deepEqual(Object.values(resumed.readFindings ?? {})[0]?.evidence, [evidence]);
    assert.equal((await f.manager.state(reader.sessionId)).status, "exited");
    assert.equal(JSON.parse(readFileSync(join(reader.cwd, ".git", "infinite-team-context.json"), "utf8")).readOutput, "findings");
    await restarted.close(); await restarted.idle();
  } finally { await close(); }
});
