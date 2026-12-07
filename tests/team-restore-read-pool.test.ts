import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Stored, TeamService, TeamServiceOptions } from "../packages/host/src/teams.js";
import type { TeamMember, TeamReport } from "../packages/host/src/team-types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { hostProcesses } from "../packages/host/src/process-census.js";
import { limitLineup } from "./team-fixture.js";

const request: TeamReport = { kind: "read", summary: "Inspect the module", phases: [{ id: "inspect", steps: [
  { id: "callers", title: "Read callers", instructions: "Read the module's call sites.", output: "findings" },
] }] };
const findings: TeamReport = { kind: "read-result", output: "findings", partial: false, summary: "Found both callers.",
  evidence: [{ source: "src/api.ts", observation: "Two callers use this module." }] };

function scheduler(service: TeamService, id: string) {
  const host = service as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
  const stored = host.record(id);
  return { stored, tick: () => host.step(stored) };
}

for (const cut of ["prepare", "result", "dirty-result", "fenced-result", "unattributed-prepare", "live-result", "wrapped-result", "stall", "limit", "missing", "cap"] as const) {
  test(`restore during a scout workspace operation: ${cut}`, async t => {
    const f = schedulerFixture();
    t.after(() => f.close());
    f.config.projects[0]!.team = { checks: [] };
    f.config.teams!.stallMinutes = 60;
    f.run.headCommit = f.run.baseCommit;
    if (cut === "limit") f.run.lineup = structuredClone(limitLineup);
    if (cut === "wrapped-result") f.config.teams!.commandPrefix = { command: "env", args: [] };
    f.writeTeam();
    const service = f.openTeam();
    const before = scheduler(service, f.run.id);
    function report(member: TeamMember, value: TeamReport) {
      f.report(member.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: member.memberId, revision: member.revision, report: value });
    }
    const preparing = cut === "prepare" || cut === "unattributed-prepare";
    const read = structuredClone(request);
    if (cut === "limit" && read.kind === "read") read.phases[0]!.steps[0]!.agentProfileId = "haiku";
    report(before.stored.run.members[0]!, read);
    const retry = cut === "stall" || cut === "limit" || cut === "missing";
    const sent = new Set<string>();
    const interrupted = await waitFor(async () => {
      await before.tick();
      const reader = before.stored.run.members.find(member => member.role === "scout" && member.status === "running");
      if (reader && !sent.has(reader.memberId)) {
        if (cut === "stall") f.config.teams!.stallMinutes = 5;
        else if (cut === "missing") f.exitWithoutNativeSession(reader.sessionId);
        else if (cut === "cap") reader.startedAt = new Date(Date.now() - 20 * 60000).toISOString();
        else if (cut === "limit") f.post(reader.sessionId, "signal", { kind: "provider-limit", limit: "usage", confidence: "corroborated", provider: "claude", source: "hook", message: "Usage exhausted" });
        else report(reader, findings);
        sent.add(reader.memberId);
      }
      const pending = before.stored.pending;
      if (preparing ? pending?.kind === "member" : sent.size > 0 && pending?.kind === (cut === "missing" ? "member" : "result") && pending.source?.role === "scout")
        return f.readRecord<Stored>("team", f.run.id);
    }, Boolean);
    assert.ok(interrupted?.pending);
    await service.close(); await service.idle();
    const stopped = interrupted.run.members.find(member => member.role === "scout");
    if (cut === "dirty-result") {
      assert.ok(stopped);
      writeFileSync(join(stopped.cwd, "after-report.txt"), "Unexpected edit");
    }
    if (cut === "fenced-result") interrupted.pending.failure = { code: "command-stop-unconfirmed", at: new Date().toISOString(), reason: "A process may still run." };
    if (cut === "unattributed-prepare") delete interrupted.pending.source;
    f.writeRecord("team", f.run.id, interrupted);
    f.config.teams!.stallMinutes = 60;
    let live = cut === "live-result";
    const inspected: string[] = [];
    const options: TeamServiceOptions = { processes: { ...hostProcesses, census: async (_witness, directory) => {
      inspected.push(directory);
      return { ok: true, findings: live ? [{ pid: 42, reason: "recorded-process" }] : [] };
    } } };
    const restarted = f.openTeam(options);
    try {
      const after = scheduler(restarted, f.run.id);
      if (cut === "fenced-result" || cut === "unattributed-prepare") {
        assert.equal(after.stored.run.status, "blocked");
        assert.equal(after.stored.pending?.id, interrupted.pending.id);
        return;
      }
      assert.notEqual(after.stored.run.status, "blocked", after.stored.run.reason);
      if (live) {
        await after.tick();
        assert.equal(after.stored.pending?.id, interrupted.pending.id);
        assert.equal(after.stored.census?.state, "running");
        live = false;
      }
      if (cut === "wrapped-result") {
        assert.equal(interrupted.pending.recording, true);
        await after.tick();
        assert.equal(after.stored.pending?.id, interrupted.pending.id);
        assert.equal(after.stored.census?.state, "unknown");
        await restarted.processesEnded(f.run.id, { requestId: randomUUID() });
        assert.ok(after.stored.pending?.processesEnded);
      }
      await waitFor(async () => {
        await after.tick();
        const reader = after.stored.run.members.find(member => member.role === "scout" && member.status === "running");
        if (reader && !sent.has(reader.memberId)) { report(reader, findings); sent.add(reader.memberId); }
        return after.stored.run.members.find(member => member.role === "project-manager" && member.memberId !== f.run.members[0]!.memberId && member.status === "running");
      }, Boolean);
      const step = after.stored.run.reads?.requests[0]?.phases[0]?.steps[0];
      assert.equal(step?.status, cut === "dirty-result" || cut === "cap" ? "failed" : "complete");
      assert.equal(step?.memberIds.length, retry ? 2 : 1);
      assert.equal(sent.size, retry ? 2 : 1);
      const scouts = after.stored.run.members.filter(member => member.role === "scout");
      if (cut === "limit") assert.deepEqual(scouts.map(member => member.modelProfile?.id), ["haiku", "deepseek-light"]);
      if (cut === "stall") assert.equal(scouts[1]?.stalledSourceMemberId, scouts[0]?.memberId);
      if (cut === "missing") {
        const clone = interrupted.pending.readClone;
        assert.ok(clone && stopped);
        assert.equal(clone.taskId, stopped.taskId);
        assert.notEqual(clone.memberId, stopped.memberId);
        assert.equal(inspected[0], join(f.run.workspace, "..", "members", clone.memberId));
      }
    } finally { await restarted.close(); await restarted.idle(); }
  });
}
