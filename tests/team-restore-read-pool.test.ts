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
import { readCredentialRefusal } from "../packages/host/src/team-plan-credentials.js";
import { sharedReadBasePath, sharedReadStagingPath } from "../packages/host/src/scout-workspace.js";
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

for (const cut of ["prepare", "legacy-prepare", "legacy-shared-prepare", "sibling-prepare", "foreign-prepare", "result", "dirty-result", "fenced-result", "damaged-result", "unattributed-prepare", "live-result", "wrapped-result", "stall", "limit", "missing", "cap", "scout-refusal", "manager-refusal"] as const) {
  test(`restore during a scout workspace operation: ${cut}`, async t => {
    const f = schedulerFixture();
    t.after(() => f.close());
    f.config.projects[0]!.team = { checks: [] };
    f.config.teams!.stallMinutes = 60;
    f.run.provider = "codex";
    f.run.headCommit = f.run.baseCommit;
    const shared = sharedReadBasePath(f.run.workspace, f.run.baseCommit!);
    if (cut === "limit") f.run.lineup = structuredClone(limitLineup);
    if (cut === "wrapped-result") f.config.teams!.commandPrefix = { command: "env", args: [] };
    f.writeTeam();
    const service = f.openTeam();
    const before = scheduler(service, f.run.id);
    function report(member: TeamMember, value: TeamReport) {
      f.report(member.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: member.memberId, revision: member.revision, report: value });
    }
    const preparing = cut.endsWith("prepare");
    const read = structuredClone(request);
    if (cut === "sibling-prepare" && read.kind === "read") {
      read.concurrency = 2;
      read.phases[0]!.steps.push({ id: "tests", title: "Read tests", instructions: "Inspect the module's tests.", output: "findings" });
    }
    if (cut === "limit" && read.kind === "read") read.phases[0]!.steps[0]!.agentProfileId = "haiku";
    const summary = ["fm2", "v".repeat(20)].join("_");
    const managerRefusal = cut === "manager-refusal", scoutRefusal = cut === "scout-refusal";
    report(before.stored.run.members[0]!, managerRefusal ? readCredentialRefusal({ ...request, summary }, false)! : read);
    const retry = cut === "stall" || cut === "limit" || cut === "missing" || scoutRefusal;
    const sent = new Set<string>();
    const interrupted = await waitFor(async () => {
      await before.tick();
      const reader = before.stored.run.members.find(member => member.role === "scout" && member.status === "running");
      if (cut === "sibling-prepare") {
        if (reader && before.stored.pending?.readClone) return f.readRecord<Stored>("team", f.run.id);
        return;
      }
      if (reader && !sent.has(reader.memberId)) {
        if (cut === "stall") f.config.teams!.stallMinutes = 5;
        else if (cut === "missing") f.exitWithoutNativeSession(reader.sessionId);
        else if (cut === "cap") reader.startedAt = new Date(Date.now() - 20 * 60000).toISOString();
        else if (cut === "limit") f.post(reader.sessionId, "signal", { kind: "provider-limit", limit: "usage", confidence: "corroborated", provider: "claude", source: "hook", message: "Usage exhausted" });
        else report(reader, scoutRefusal ? readCredentialRefusal({ ...findings, summary }, true)! : findings);
        sent.add(reader.memberId);
      }
      const pending = before.stored.pending;
      if (managerRefusal && pending?.kind === "result" && pending.source?.role === "project-manager") return f.readRecord<Stored>("team", f.run.id);
      if (preparing ? pending?.kind === "member" : sent.size > 0 && pending?.kind === (cut === "missing" ? "member" : "result") && pending.source?.role === "scout")
        return f.readRecord<Stored>("team", f.run.id);
    }, Boolean);
    assert.ok(interrupted?.pending);
    if (managerRefusal || scoutRefusal) {
      const source = interrupted.run.members.find(member => member.memberId === interrupted.pending?.source?.memberId);
      assert.equal(source?.report?.kind, "plan-credential-refusal");
      assert.equal(source?.readRefused, undefined);
      assert.ok(!JSON.stringify(interrupted).includes(summary));
    }
    await service.close(); await service.idle();
    const stopped = interrupted.run.members.find(member => member.role === "scout");
    if (cut === "dirty-result") {
      assert.ok(stopped);
      writeFileSync(join(stopped.cwd, "after-report.txt"), "Unexpected edit");
    }
    if (cut === "fenced-result") interrupted.pending.failure = { code: "command-stop-unconfirmed", at: new Date().toISOString(), reason: "A process may still run." };
    if (cut === "damaged-result") interrupted.run.reads = { requests: 7 } as unknown as Stored["run"]["reads"];
    if (cut === "unattributed-prepare") delete interrupted.pending.source;
    if (cut === "legacy-prepare" || cut === "legacy-shared-prepare" || cut === "foreign-prepare") {
      const { source, readClone } = interrupted.pending;
      assert.ok(source && readClone);
      if (cut === "legacy-prepare") {
        source.cwd = join(f.run.workspace, "..", "members", readClone.memberId);
        delete readClone.directory;
      } else if (cut === "legacy-shared-prepare") {
        source.cwd = shared;
        readClone.directory = shared;
      } else readClone.directory = f.run.workspace;
    }
    f.writeRecord("team", f.run.id, interrupted);
    f.config.teams!.stallMinutes = 60;
    let live = cut === "live-result";
    const inspected: string[] = [];
    const options: TeamServiceOptions = { processes: { ...hostProcesses, census: async (_witness, directory) => {
      inspected.push(directory);
      if (cut === "sibling-prepare" && directory === shared) return { ok: true, findings: [{ pid: 99, reason: "working-directory" }] };
      return { ok: true, findings: live ? [{ pid: 42, reason: "recorded-process" }] : [] };
    } } };
    const restarted = f.openTeam(options);
    try {
      const after = scheduler(restarted, f.run.id);
      if (cut === "fenced-result" || cut === "damaged-result" || cut === "unattributed-prepare" || cut === "foreign-prepare") {
        assert.equal(after.stored.run.status, "blocked");
        assert.equal(after.stored.pending?.id, interrupted.pending.id);
        if (cut === "damaged-result") {
          assert.deepEqual([after.stored.run.reads, after.stored.damagedReads?.value, after.stored.run.setAsideReadAttempts], [undefined, { requests: 7 }, 1]);
        }
        return;
      }
      assert.notEqual(after.stored.run.status, "blocked", after.stored.run.reason);
      if (cut === "sibling-prepare") {
        const sibling = interrupted.run.members.find(member => member.role === "scout" && member.status === "running");
        const clone = interrupted.pending.readClone;
        assert.ok(sibling && clone);
        assert.equal(sibling.cwd, shared);
        assert.notEqual(sibling.memberId, clone.memberId);
        const staging = sharedReadStagingPath(f.run.workspace, clone.memberId);
        assert.equal(interrupted.pending.source?.cwd, staging);
        assert.equal(clone.directory, staging);
        await after.tick();
        assert.equal(inspected[0], staging);
        assert.notEqual(after.stored.pending?.id, interrupted.pending.id);
        const readers = await waitFor(async () => {
          await after.tick();
          return after.stored.run.members.filter(member => member.role === "scout" && member.status === "running");
        }, members => members.length === 2);
        assert.ok(readers.some(member => member.memberId === sibling.memberId));
        assert.ok(readers.some(member => member.taskId === clone.taskId));
        assert.ok(readers.every(member => member.cwd === shared));
        assert.equal((await f.manager.state(sibling.sessionId)).status, "running");
        return;
      }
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
      if (managerRefusal) {
        assert.equal(after.stored.run.members.filter(member => member.readRefused).length, 1);
        assert.match(after.stored.run.members.at(-1)!.contextFeedback!, /Correct your read request.*Sprite token/);
        assert.equal(after.stored.run.reads, undefined);
        return;
      }
      const step = after.stored.run.reads?.requests[0]?.phases[0]?.steps[0];
      assert.equal(step?.status, cut === "dirty-result" || cut === "cap" ? "failed" : "complete");
      assert.equal(step?.memberIds.length, retry ? 2 : 1);
      assert.equal(sent.size, retry ? 2 : 1);
      const scouts = after.stored.run.members.filter(member => member.role === "scout");
      if (scoutRefusal) assert.match(scouts[1]!.contextFeedback!, /readResult.summary.*Sprite token/);
      if (cut === "legacy-prepare") assert.equal(inspected[0], join(f.run.workspace, "..", "members", interrupted.pending.readClone!.memberId));
      if (cut === "legacy-shared-prepare") assert.equal(inspected[0], shared);
      if (cut === "limit") {
        assert.deepEqual(scouts.map(member => member.modelProfile?.id), ["haiku", "deepseek-light"]);
        assert.equal(scouts[0]!.cwd, shared);
        assert.equal(scouts[1]!.cwd, join(f.run.workspace, "..", "members", scouts[1]!.memberId));
      }
      if (cut === "stall") assert.equal(scouts[1]?.stalledSourceMemberId, scouts[0]?.memberId);
      if (cut === "missing") {
        const clone = interrupted.pending.readClone;
        assert.ok(clone && stopped);
        assert.equal(clone.taskId, stopped.taskId);
        assert.notEqual(clone.memberId, stopped.memberId);
        assert.equal(clone.directory, sharedReadStagingPath(f.run.workspace, clone.memberId));
        assert.equal(inspected[0], clone.directory);
      }
    } finally { await restarted.close(); await restarted.idle(); }
  });
}
