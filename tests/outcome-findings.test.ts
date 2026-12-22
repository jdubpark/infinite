import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configurationModule, configurationProjector } from "../packages/host/src/configuration-store.js";
import { EventOutbox, type OutboxEvent } from "../packages/host/src/evidence/outbox.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { backfillRun } from "../packages/host/src/outcome-backfill.js";
import { buildCells, wilsonInterval, type CellQuery } from "../packages/host/src/outcome-cells.js";
import { extractFindingCitations, resolveTaskFindingRefs, verifyFindingCitations } from "../packages/host/src/outcome-findings.js";
import { outcomeProjector } from "../packages/host/src/outcome-projector.js";
import { queryCells, queryRollup } from "../packages/host/src/outcome-reads.js";
import { ownerSignal } from "../packages/host/src/outcome-signals.js";
import { outcomeModule, readOutcome, writeOutcome, type OutcomeRow } from "../packages/host/src/outcome-store.js";
import { runEventKey } from "../packages/host/src/run-events.js";
import { teamPromptSpec } from "../packages/host/src/team-prompts.js";
import { readStepTaskId } from "../packages/host/src/team-read-pool.js";
import { teamTaskPlanSchema, type TeamMember, type TeamRun } from "../packages/host/src/team-types.js";
import { CommandStopUnconfirmed, commandScope, prepareMemberWorkspace } from "../packages/host/src/team-workspace.js";
import type { Stored, TeamService } from "../packages/host/src/teams.js";
import { SealedDirectorySyncError, writeSealed } from "../packages/host/src/vault.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { inProcessHost, waitFor } from "./helpers.js";
import { git, mixedLineup } from "./team-fixture.js";

const RUN = "run-1";
const BASE = "b".repeat(40);
const HEAD = "h".repeat(40);
const COMMIT = "c".repeat(40);
const DIFF = { added: 3, removed: 1, files: 1, docs: false, tests: true };
const IMPL_FEATURES = { role: "implementer", area: "core", kind: "feature", risk: "normal", featureVersion: 1, featureMap: "default" };
const SCOUT_FEATURES = { role: "scout", area: "none", kind: "investigation", risk: "normal", featureVersion: 1, featureMap: "default" };
const SUMMARY_COUNTS = {
  tasks: 1, integrated: 1, members: 3, round: 0, checks: 1, recoveries: 0, decisionsByOwner: 0,
  decisionsByCoordinator: 0, steering: 0, permissionEscalations: 0, continuations: 0,
};
const at = (minute: number) => `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`;

function harness() {
  const root = mkdtempSync(join(tmpdir(), "infinite-outcome-findings-"));
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(join(root, "state")), vaultKey: randomBytes(32) });
  store.register(configurationModule());
  store.register(outcomeModule({ now: () => at(59) }));
  const outbox = new EventOutbox(store);
  outbox.registerProjector(configurationProjector());
  outbox.registerProjector(outcomeProjector(store));
  return {
    store,
    outbox,
    flush(events: readonly OutboxEvent[]) {
      const result = outbox.flush(events);
      assert.equal(result.stored, true);
      assert.equal(result.refused, 0);
    },
    close() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

let seqCounter = 0;
function ev(kind: string, runId: string, time: string, fields: {
  revision?: number; memberId?: string; taskId?: string; data?: Record<string, unknown>; parts?: (string | number)[];
} = {}): OutboxEvent {
  seqCounter += 1;
  return {
    key: runEventKey(kind, runId, [seqCounter, ...(fields.parts ?? [])]),
    runId,
    revision: fields.revision ?? 1,
    at: time,
    kind,
    ...(fields.memberId === undefined ? {} : { memberId: fields.memberId }),
    ...(fields.taskId === undefined ? {} : { taskId: fields.taskId }),
    data: { v: 1, ...(fields.data ?? {}) },
  };
}

function openTeamHarness() {
  const f = schedulerFixture();
  writeFileSync(join(f.run.workspace, "fifteen.ts"), Array.from({ length: 15 }, (_, index) => `export const line${index + 1} = ${index + 1};`).join("\n") + "\n");
  writeFileSync(join(f.run.workspace, "empty.ts"), "");
  writeFileSync(join(f.run.workspace, "binary.bin"), Buffer.from([0x61, 0x00, 0x62, 0x0a]));
  mkdirSync(join(f.run.workspace, "nested"), { recursive: true });
  writeFileSync(join(f.run.workspace, "nested", "inside.ts"), "export const ok = true;\n");
  git(f.run.workspace, "add", "fifteen.ts", "empty.ts", "binary.bin", "nested/inside.ts");
  git(f.run.workspace, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Add fixture files");
  const head = git(f.run.workspace, "rev-parse", "HEAD");
  f.run.baseCommit = head;
  f.run.headCommit = head;
  f.run.lineup = structuredClone(mixedLineup);
  f.run.members[0]!.baseCommit = head;
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
  store.register(configurationModule());
  store.register(outcomeModule({ now: () => at(59) }));
  const outbox = new EventOutbox(store);
  outbox.registerProjector(configurationProjector());
  outbox.registerProjector(outcomeProjector(store));
  const open = () => {
    f.writeTeam();
    const teams = f.openTeam({ events: outbox });
    const scheduler = teams as unknown as { record(id: string): Stored; consume(stored: Stored, member: TeamMember): void; step(stored: Stored): Promise<void> };
    return { teams, scheduler };
  };
  return { f, store, outbox, head, open, close: () => { store.close(); f.close(); } };
}

test("discovery scout with unresolved path or out-of-bounds lines is recorded as failed by host check", async () => {
  const ctx = openTeamHarness();
  let teams: TeamService | undefined;
  try {
    const missingMemberId = randomUUID();
    const oobMemberId = randomUUID();
    const validMemberId = randomUUID();
    const outsideMemberId = randomUUID();
    const cwdMissing = await prepareMemberWorkspace(ctx.f.run.workspace, missingMemberId, ctx.head, ctx.f.config.teams?.commandPrefix);
    const cwdOob = await prepareMemberWorkspace(ctx.f.run.workspace, oobMemberId, ctx.head, ctx.f.config.teams?.commandPrefix);
    const cwdValid = await prepareMemberWorkspace(ctx.f.run.workspace, validMemberId, ctx.head, ctx.f.config.teams?.commandPrefix);
    const cwdOutside = await prepareMemberWorkspace(ctx.f.run.workspace, outsideMemberId, ctx.head, ctx.f.config.teams?.commandPrefix);
    const mkScout = (memberId: string, taskId: string, cwd: string, evidence: { source: string; observation: string }[]): TeamMember => ({
      ...ctx.f.run.members[0]!,
      memberId,
      role: "scout",
      taskId,
      cwd,
      baseCommit: ctx.head,
      status: "reported",
      report: { kind: "findings", summary: `Scout ${taskId}`, evidence },
    });
    const mMissing = mkScout(missingMemberId, "s-missing", cwdMissing, [{ source: "does-not-exist.ts", observation: "Fabricated file." }]);
    const mOob = mkScout(oobMemberId, "s-oob", cwdOob, [
      { source: "fifteen.ts#L10-L20", observation: "Past line 15." },
      { source: "empty.ts", observation: 'Claims empty file contains "x".' },
    ]);
    const mValid = mkScout(validMemberId, "s-valid", cwdValid, [
      { source: "fifteen.ts#L10-L15", observation: "Exact valid range." },
      { source: "fifteen.ts:1-5", observation: "Colon line syntax." },
    ]);
    const mOutside = mkScout(outsideMemberId, "s-outside", cwdOutside, [{ source: "https://example.invalid/spec", observation: "External URL." }]);
    ctx.f.run.members = [ctx.f.run.members[0]!, mMissing, mOob, mValid, mOutside];
    ctx.f.run.discovery = {
      revision: ctx.f.run.revision,
      summary: "Check repository citations",
      tasks: [
        { id: "s-missing", title: "Missing", instructions: "Read missing", agentProfileId: "spark-high", status: "running", memberId: missingMemberId },
        { id: "s-oob", title: "Out of bounds", instructions: "Read lines", agentProfileId: "spark-high", status: "running", memberId: oobMemberId },
        { id: "s-valid", title: "Valid", instructions: "Read valid", agentProfileId: "spark-high", status: "running", memberId: validMemberId },
        { id: "s-outside", title: "Outside", instructions: "Read url", agentProfileId: "spark-high", status: "running", memberId: outsideMemberId },
      ],
    };
    ctx.outbox.flush([
      ev("run.created", ctx.f.run.id, at(0), { data: { projectId: ctx.f.run.projectId, purpose: "work" } }),
      ev("run.prepared", ctx.f.run.id, at(0), { data: { baseCommit: ctx.head } }),
      ev("discovery.accepted", ctx.f.run.id, at(1), {
        data: {
          parallelism: 2,
          scouts: ["s-missing", "s-oob", "s-valid", "s-outside"].map(taskId => ({ taskId, profileId: "spark-high", features: SCOUT_FEATURES })),
        },
      }),
      ...[mMissing, mOob, mValid, mOutside].map((member, index) => ev("member.started", ctx.f.run.id, at(2 + index), {
        memberId: member.memberId,
        taskId: member.taskId,
        data: { role: "scout", purpose: "work", sessionId: member.sessionId, startedAt: at(2 + index), baseCommit: ctx.head, provider: "codex", profileId: "spark-high", model: "m-scout" },
      })),
    ]);
    const opened = ctx.open();
    teams = opened.teams;
    const stored = opened.scheduler.record(ctx.f.run.id);
    for (const member of [mMissing, mOob, mValid, mOutside]) {
      opened.scheduler.consume(stored, stored.run.members.find(item => item.memberId === member.memberId)!);
      await waitFor(async () => stored.pending === undefined, Boolean, 30000);
    }
    await teams.idle();

    const rowMissing = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${missingMemberId}`));
    const rowOob = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${oobMemberId}`));
    const rowValid = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${validMemberId}`));
    const rowOutside = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${outsideMemberId}`));

    assert.equal(rowMissing?.disposition, "completed");
    assert.deepEqual([rowMissing?.integrated, rowMissing?.accepted, rowMissing?.firstPass, rowMissing?.held], [null, null, null, null]);
    assert.deepEqual(rowMissing?.payload.finding, { cited: 0, citations: 1, checked: 1, failed: 1, used: null });
    assert.deepEqual(rowOob?.payload.finding, { cited: 0, citations: 2, checked: 2, failed: 2, used: null });
    assert.deepEqual(rowValid?.payload.finding, { cited: 1, citations: 2, checked: 2, failed: 0, used: null });
    assert.deepEqual(rowOutside?.payload.finding, { cited: null, citations: 1, checked: 0, failed: 0, used: null });

    const serialized = JSON.stringify([rowMissing, rowOob, rowValid, rowOutside]);
    assert.equal(serialized.includes("fifteen.ts"), false, "no repository path leaks into outcome rows");
    assert.equal(serialized.includes("does-not-exist.ts"), false);
    assert.equal(serialized.includes("example.invalid"), false);
  } finally {
    await teams?.close();
    await teams?.idle();
    ctx.close();
  }
});

test("citation verifier handles empty files, directories, tree or blob oids, binary files, quotes, and owner evidence refs", async () => {
  const ctx = openTeamHarness();
  try {
    const controller = new AbortController();
    const check = (
      sources: (string | { source: string; quotes?: string[] })[],
      ownerEvidence: readonly string[] = ["Goal evidence alpha beta"],
    ) => verifyFindingCitations({
      cwd: ctx.f.run.workspace,
      baseCommit: ctx.head,
      sources,
      ownerEvidence,
      signal: controller.signal,
    });
    assert.equal(await check([]), undefined);
    assert.deepEqual(await check(["empty.ts"]), { cited: 1, citations: 1, checked: 1, failed: 0 });
    assert.deepEqual(await check(["empty.ts#L1"]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check(["nested"]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check(["../outside.ts"]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check([`fifteen.ts@${"0".repeat(40)}`]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    const blobOid = git(ctx.f.run.workspace, "hash-object", "fifteen.ts");
    const treeOid = git(ctx.f.run.workspace, "rev-parse", "HEAD^{tree}");
    git(ctx.f.run.workspace, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "tag", "-a", "v-test", "-m", "Annotated tag");
    const tagOid = git(ctx.f.run.workspace, "rev-parse", "v-test");
    assert.deepEqual(await check([`fifteen.ts@${blobOid}`]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check([`fifteen.ts@${treeOid}`]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check([`fifteen.ts@${tagOid}`]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check(["binary.bin#L1"]), { cited: null, citations: 1, checked: 0, failed: 0 });
    assert.deepEqual(await check(extractFindingCitations({ kind: "findings", evidence: [{ source: "empty.ts", observation: 'Contains "x"' }] })), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check(extractFindingCitations({ kind: "findings", evidence: [{ source: "fifteen.ts#L1-L2", observation: 'Says "export const line1 = 1;\nexport const line2 = 2;"' }] })), { cited: 1, citations: 1, checked: 1, failed: 0 });
    const manyQuotes = [...Array.from({ length: 15 }, (_, index) => `"line${index + 1}"`), '"export"', '"const"'].join(" ");
    assert.deepEqual(await check(extractFindingCitations({ kind: "findings", evidence: [{ source: "fifteen.ts", observation: manyQuotes }] })), { cited: null, citations: 1, checked: 0, failed: 0 });
    assert.deepEqual(await check([{ source: "fifteen.ts#L10-L15", quotes: ["export   const line10 = 10;"] }]), { cited: 1, citations: 1, checked: 1, failed: 0 });
    assert.deepEqual(await check([{ source: "fifteen.ts#L10-L15", quotes: ["fabricated quote"] }]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check(["evidence:1"]), { cited: 1, citations: 1, checked: 1, failed: 0 });
    assert.deepEqual(await check([{ source: "evidence:1", quotes: ["evidence   alpha"] }]), { cited: 1, citations: 1, checked: 1, failed: 0 });
    assert.deepEqual(await check([{ source: "evidence:1", quotes: ["absent claim"] }]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check(["evidence:2"]), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check(["evidence:1"], []), { cited: 0, citations: 1, checked: 1, failed: 1 });
    assert.deepEqual(await check(["fifteen.ts#L1-L15", "https://example.invalid/doc"]), { cited: null, citations: 2, checked: 1, failed: 0 });
  } finally {
    ctx.close();
  }
});

test("a citation read records its child and reports an unconfirmed stop to the operation", { skip: process.platform === "win32" }, async t => {
  const controller = new AbortController();
  const kill = process.kill.bind(process);
  let recorded: number | undefined;
  let admitted = false;
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (recorded && pid === -recorded && signal === "SIGKILL") throw Object.assign(new Error("Stop refused"), { code: "EPERM" });
    return kill(pid, signal);
  });
  const scope = {
    starting: () => Promise.resolve().then(() => { admitted = true; }),
    started: (pid: number | undefined) => {
      recorded = pid;
      assert.equal(admitted, true);
      controller.abort();
    },
  };
  try {
    const check = commandScope.run(scope, () => verifyFindingCitations({
      cwd: process.cwd(), baseCommit: BASE, sources: ["a.ts"], signal: controller.signal,
      prefix: { command: process.execPath, args: ["-e", "setTimeout(() => {}, 1000)", "--"] },
    }));
    await assert.rejects(check, CommandStopUnconfirmed);
    assert.ok(recorded && kill(recorded, 0), "the refused child is still alive under its recorded PID");
  } finally {
    if (recorded) {
      try { kill(recorded, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  }
});

test("a citation spawn that throws closes the command recorder without a PID", async () => {
  const starts: (number | undefined)[] = [];
  const result = await commandScope.run({ starting: () => undefined, started: pid => { starts.push(pid); } }, () => verifyFindingCitations({
    cwd: process.cwd(), baseCommit: BASE, sources: [`a.ts@${BASE}`], signal: new AbortController().signal,
    prefix: { command: "", args: [] },
  }));
  assert.deepEqual(starts, [undefined]);
  assert.deepEqual(result, { cited: null, citations: 1, checked: 0, failed: 0 });
});

test("read-pool scouts verify citations, record owner ratings, and link to later accepted tasks without gap flags", async () => {
  const ctx = openTeamHarness();
  let teams: TeamService | undefined;
  try {
    const pm = ctx.f.run.members[0]!;
    pm.status = "reported";
    pm.report = {
      kind: "read",
      summary: "Read repository files",
      phases: [{
        id: "p1",
        steps: [
          { id: "inspect-good", title: "Inspect fifteen", instructions: "Read fifteen.ts", output: "findings", agentProfileId: "spark-high" },
          { id: "inspect-bad", title: "Inspect ghost", instructions: "Locate ghost.ts", output: "locations", agentProfileId: "spark-high" },
        ],
      }],
    };
    ctx.outbox.flush([
      ev("run.created", ctx.f.run.id, at(0), { data: { projectId: ctx.f.run.projectId, purpose: "work" } }),
      ev("run.prepared", ctx.f.run.id, at(0), { data: { baseCommit: ctx.head } }),
    ]);

    const opened = ctx.open();
    teams = opened.teams;
    const stored = opened.scheduler.record(ctx.f.run.id);
    opened.scheduler.consume(stored, stored.run.members[0]!);
    await waitFor(async () => stored.pending === undefined || stored.pending.failure !== undefined, Boolean, 10000);
    assert.equal(stored.pending?.failure, undefined);
    assert.equal(stored.run.status, "discovering");
    await teams.idle();

    const goodMemberId = randomUUID();
    const badMemberId = randomUUID();
    const goodTaskId = readStepTaskId(pm.memberId, "inspect-good");
    const badTaskId = readStepTaskId(pm.memberId, "inspect-bad");
    const cwdGood = await prepareMemberWorkspace(ctx.f.run.workspace, goodMemberId, ctx.head, ctx.f.config.teams?.commandPrefix);
    const cwdBad = await prepareMemberWorkspace(ctx.f.run.workspace, badMemberId, ctx.head, ctx.f.config.teams?.commandPrefix);
    assert.equal(teams.readPool.markStarted(stored, pm.memberId, "inspect-good", goodMemberId).ok, true);
    assert.equal(teams.readPool.markStarted(stored, pm.memberId, "inspect-bad", badMemberId).ok, true);

    const goodScout: TeamMember = {
      ...pm,
      memberId: goodMemberId,
      role: "scout",
      taskId: goodTaskId,
      cwd: cwdGood,
      baseCommit: ctx.head,
      status: "reported",
      report: {
        kind: "read-result",
        output: "findings",
        partial: false,
        summary: "Found line 10",
        evidence: [{ source: "fifteen.ts#L1-L10", observation: "Exports ten lines." }],
      },
    };
    const badScout: TeamMember = {
      ...pm,
      memberId: badMemberId,
      role: "scout",
      taskId: badTaskId,
      cwd: cwdBad,
      baseCommit: ctx.head,
      status: "reported",
      report: {
        kind: "read-result",
        output: "locations",
        partial: false,
        summary: "Invented location",
        items: [{ path: "ghost.ts", symbols: ["missing"], role: "entrypoint" }],
      },
    };
    stored.run.members.push(goodScout, badScout);
    ctx.outbox.flush([
      ev("member.started", ctx.f.run.id, at(2), { memberId: goodMemberId, taskId: goodTaskId, data: { role: "scout", purpose: "work", sessionId: randomUUID(), startedAt: at(2), baseCommit: ctx.head, provider: "codex", profileId: "spark-high", model: "m-scout" } }),
      ev("member.started", ctx.f.run.id, at(3), { memberId: badMemberId, taskId: badTaskId, data: { role: "scout", purpose: "work", sessionId: randomUUID(), startedAt: at(3), baseCommit: ctx.head, provider: "codex", profileId: "spark-high", model: "m-scout" } }),
    ]);

    opened.scheduler.consume(stored, goodScout);
    await waitFor(async () => stored.pending === undefined, Boolean, 30000);
    opened.scheduler.consume(stored, badScout);
    await waitFor(async () => stored.pending === undefined, Boolean, 30000);
    await teams.idle();

    const goodRow = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${goodMemberId}`));
    const badRow = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${badMemberId}`));
    assert.equal(goodRow?.flags.includes("gap"), false, "read-pool scout starts with features and no gap flag");
    assert.equal(badRow?.flags.includes("gap"), false);
    assert.deepEqual(goodRow?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: null });
    assert.deepEqual(badRow?.payload.finding, { cited: 0, citations: 1, checked: 1, failed: 1, used: null });

    const rateByStepId = teams.rateTask(ctx.f.run.id, "inspect-good", { requestId: randomUUID(), score: 5, note: "Accurate", expectedRevision: stored.run.revision });
    const rateByTaskId = teams.rateTask(ctx.f.run.id, badTaskId, { requestId: randomUUID(), score: 1, note: "Hallucinated file", expectedRevision: stored.run.revision });
    assert.equal(rateByStepId.ownerRating?.score, 5);
    assert.equal(rateByTaskId.ownerRating?.score, 1);

    const plannerId = randomUUID();
    const cwdPlan = await prepareMemberWorkspace(ctx.f.run.workspace, plannerId, ctx.head, ctx.f.config.teams?.commandPrefix);
    const planner: TeamMember = {
      ...pm,
      memberId: plannerId,
      role: "project-manager",
      cwd: cwdPlan,
      baseCommit: ctx.head,
      status: "reported",
      report: {
        kind: "plan",
        summary: "Plan using read finding",
        tasks: [{
          id: "t1",
          title: "Edit fifteen",
          instructions: "Update fifteen.ts",
          agentProfileId: "spark-high",
          paths: ["fifteen.ts"],
          dependsOn: [],
          uses: ["inspect-good"],
        }],
      },
    };
    stored.run.members.push(planner);
    opened.scheduler.consume(stored, planner);
    await waitFor(async () => stored.pending === undefined, Boolean, 30000);

    const implId = randomUUID();
    const impl: TeamMember = {
      ...pm,
      memberId: implId,
      role: "implementer",
      taskId: "t1",
      cwd: cwdPlan,
      baseCommit: ctx.head,
      status: "reported",
      report: { kind: "result", summary: "Updated fifteen" },
    };
    stored.run.members.push(impl);
    ctx.outbox.flush([
      ev("member.started", ctx.f.run.id, at(5), { memberId: implId, taskId: "t1", data: { role: "implementer", purpose: "work", sessionId: randomUUID(), startedAt: at(5), baseCommit: ctx.head, provider: "claude", profileId: "sonnet-high", model: "m-impl" } }),
    ]);
    const consumer = (teams as unknown as { consumer: { applyTaskIntegration: (s: Stored, m: TeamMember, t: TeamRun["tasks"][number], d: { commit: string; head: string }) => void }; save(s: Stored): void });
    consumer.consumer.applyTaskIntegration(stored, impl, stored.run.tasks[0]!, { commit: COMMIT, head: HEAD });
    consumer.save(stored);
    ctx.outbox.flush([
      ev("review.recorded", ctx.f.run.id, at(6), {
        memberId: "m-rev",
        data: { verdict: "approved", headCommit: HEAD, baseCommit: ctx.head, reviewer: { provider: "codex", profileId: "rev", model: "m-rev" } },
      }),
    ]);
    await teams.idle();

    const goodAfter = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${goodMemberId}`));
    const badAfter = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${badMemberId}`));
    assert.deepEqual(goodAfter?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: 1, usedByTasks: ["t1"] });
    assert.equal(goodAfter?.payload.ownerRating?.score, 5);
    assert.equal(badAfter?.payload.ownerRating?.score, 1);
    assert.equal(JSON.stringify([goodAfter, badAfter]).includes("Hallucinated file"), false);
  } finally {
    await teams?.close();
    await teams?.idle();
    ctx.close();
  }
});

test("scout finding cited by an accepted task updates the scout outcome row while same-model review does not", () => {
  const h = harness();
  try {
    h.flush([
      ev("run.created", RUN, at(0), { data: { projectId: "example", purpose: "work" } }),
      ev("run.prepared", RUN, at(0), { data: { baseCommit: BASE } }),
      ev("discovery.accepted", RUN, at(1), {
        data: {
          parallelism: 2,
          scouts: [
            { taskId: "s1", profileId: "scout-p", features: SCOUT_FEATURES },
            { taskId: "s2", profileId: "scout-p", features: SCOUT_FEATURES },
            { taskId: "s3", profileId: "scout-p", features: SCOUT_FEATURES },
          ],
        },
      }),
      ev("member.started", RUN, at(2), { memberId: "m-s1", taskId: "s1", data: { role: "scout", purpose: "work", sessionId: "sess-s1", startedAt: at(2), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", RUN, at(3), { memberId: "m-s1", taskId: "s1", data: { finding: { cited: 1, citations: 2, checked: 2, failed: 0 } } }),
      ev("member.started", RUN, at(4), { memberId: "m-s2", taskId: "s2", data: { role: "scout", purpose: "work", sessionId: "sess-s2", startedAt: at(4), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", RUN, at(5), { memberId: "m-s2", taskId: "s2", data: { finding: { cited: 0, citations: 1, checked: 1, failed: 1 } } }),
      ev("member.started", RUN, at(6), { memberId: "m-s3", taskId: "s3", data: { role: "scout", purpose: "work", sessionId: "sess-s3", startedAt: at(6), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", RUN, at(7), { memberId: "m-s3", taskId: "s3", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
      ev("task.planned", RUN, at(8), { taskId: "t1", data: { profileId: "impl-p", paths: ["a.ts"], uses: ["s1"], features: IMPL_FEATURES } }),
      ev("task.planned", RUN, at(8), { taskId: "t2", data: { profileId: "impl-same", paths: ["b.ts"], uses: ["s2"], features: IMPL_FEATURES } }),
      ev("member.started", RUN, at(9), { memberId: "m-t1", taskId: "t1", data: { role: "implementer", purpose: "work", sessionId: "sess-t1", startedAt: at(9), baseCommit: BASE, provider: "claude", profileId: "impl-p", model: "m-impl" } }),
      ev("task.integrated", RUN, at(10), { memberId: "m-t1", taskId: "t1", data: { commit: COMMIT, headCommit: HEAD, baseCommit: BASE, diff: DIFF, uses: [`${RUN}:m-s1`] } }),
      ev("member.started", RUN, at(11), { memberId: "m-t2", taskId: "t2", data: { role: "implementer", purpose: "work", sessionId: "sess-t2", startedAt: at(11), baseCommit: BASE, provider: "claude", profileId: "impl-same", model: "m-rev" } }),
      ev("task.integrated", RUN, at(12), { memberId: "m-t2", taskId: "t2", data: { commit: COMMIT, headCommit: HEAD, baseCommit: BASE, diff: DIFF, uses: [`${RUN}:m-s2`] } }),
    ]);

    assert.equal(h.store.read(db => readOutcome(db, `${RUN}:m-s1`))?.payload.finding?.used, null, "not marked used before review approval");

    h.flush([
      ev("review.recorded", RUN, at(13), {
        memberId: "m-rev",
        data: { verdict: "approved", headCommit: HEAD, baseCommit: BASE, reviewer: { provider: "claude", profileId: "rev", model: "m-rev" } },
      }),
    ]);

    const s1 = h.store.read(db => readOutcome(db, `${RUN}:m-s1`));
    const s2 = h.store.read(db => readOutcome(db, `${RUN}:m-s2`));
    const s3 = h.store.read(db => readOutcome(db, `${RUN}:m-s3`));
    assert.deepEqual(s1?.payload.finding, { cited: 1, citations: 2, checked: 2, failed: 0, used: 1, usedByTasks: ["t1"] });
    assert.equal(s2?.payload.finding?.used, null, "same-model-review approval does not count as accepted usage");
    assert.equal(s3?.payload.finding?.used, null, "unused scout stays unknown until window closes");

    h.flush([ev("run.settled", RUN, at(14), { parts: ["ready-for-review"], data: { status: "ready-for-review", summary: SUMMARY_COUNTS } })]);

    const s1After = h.store.read(db => readOutcome(db, `${RUN}:m-s1`));
    const s2After = h.store.read(db => readOutcome(db, `${RUN}:m-s2`));
    const s3After = h.store.read(db => readOutcome(db, `${RUN}:m-s3`));
    assert.deepEqual(s1After?.payload.finding, { cited: 1, citations: 2, checked: 2, failed: 0, used: 1, usedByTasks: ["t1"] });
    assert.deepEqual(s2After?.payload.finding, { cited: 0, citations: 1, checked: 1, failed: 1, used: 0, windowClosedAt: at(14) });
    assert.deepEqual(s3After?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: 0, windowClosedAt: at(14) });

    const impl = h.store.read(db => readOutcome(db, `${RUN}:m-t1`));
    assert.deepEqual([impl?.integrated, impl?.accepted, impl?.firstPass, impl?.held], [1, 1, 1, null]);
    assert.equal(impl?.payload.finding, undefined, "implementer rows carry no finding measure");
  } finally {
    h.close();
  }
});

test("goal scout used window spans the next cycle and ignores replay runs", () => {
  const h = harness();
  try {
    const goalId = randomUUID();
    h.flush([
      ev("run.created", "run-c1", at(0), { data: { projectId: "example", purpose: "work", goalId, goalCycle: 1 } }),
      ev("run.prepared", "run-c1", at(0), { data: { baseCommit: BASE } }),
      ev("discovery.accepted", "run-c1", at(1), {
        data: { parallelism: 2, scouts: [{ taskId: "s1", profileId: "scout-p", features: SCOUT_FEATURES }, { taskId: "s2", profileId: "scout-p", features: SCOUT_FEATURES }] },
      }),
      ev("member.started", "run-c1", at(2), { memberId: "m-s1", taskId: "s1", data: { role: "scout", purpose: "work", sessionId: "sess-1", startedAt: at(2), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", "run-c1", at(3), { memberId: "m-s1", taskId: "s1", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
      ev("member.started", "run-c1", at(4), { memberId: "m-s2", taskId: "s2", data: { role: "scout", purpose: "work", sessionId: "sess-2", startedAt: at(4), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", "run-c1", at(5), { memberId: "m-s2", taskId: "s2", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
      ev("run.settled", "run-c1", at(6), { parts: ["no-change"], data: { status: "no-change", summary: SUMMARY_COUNTS } }),
    ]);

    assert.equal(h.store.read(db => readOutcome(db, "run-c1:m-s1"))?.payload.finding?.used, null);
    assert.equal(h.store.read(db => readOutcome(db, "run-c1:m-s2"))?.payload.finding?.used, null);

    h.flush([
      ev("run.created", "run-replay", at(7), { data: { projectId: "example", purpose: "replay", trialId: "trial-1", goalId, goalCycle: 2 } }),
      ev("run.settled", "run-replay", at(8), { parts: ["ready-for-review"], data: { status: "ready-for-review", summary: SUMMARY_COUNTS } }),
    ]);
    assert.equal(h.store.read(db => readOutcome(db, "run-c1:m-s2"))?.payload.finding?.used, null, "replay run must not close production scout window");

    h.flush([
      ev("run.created", "run-c2", at(10), { data: { projectId: "example", purpose: "work", goalId, goalCycle: 2 } }),
      ev("run.prepared", "run-c2", at(10), { data: { baseCommit: BASE } }),
      ev("task.planned", "run-c2", at(11), { taskId: "t-c2", data: { profileId: "impl-p", paths: ["a.ts"], uses: ["run-c1:m-s1"], features: IMPL_FEATURES } }),
      ev("member.started", "run-c2", at(12), { memberId: "m-t2", taskId: "t-c2", data: { role: "implementer", purpose: "work", sessionId: "sess-t2", startedAt: at(12), baseCommit: BASE, provider: "claude", profileId: "impl-p", model: "m-impl" } }),
      ev("task.integrated", "run-c2", at(13), { memberId: "m-t2", taskId: "t-c2", data: { commit: COMMIT, headCommit: HEAD, baseCommit: BASE, diff: DIFF, uses: ["run-c1:m-s1"] } }),
      ev("review.recorded", "run-c2", at(14), { memberId: "m-rev", data: { verdict: "approved", headCommit: HEAD, baseCommit: BASE, reviewer: { provider: "codex", profileId: "rev", model: "m-rev" } } }),
      ev("run.settled", "run-c2", at(15), { parts: ["ready-for-review"], data: { status: "ready-for-review", summary: SUMMARY_COUNTS } }),
    ]);

    assert.deepEqual(h.store.read(db => readOutcome(db, "run-c1:m-s1"))?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: 1, usedByTasks: ["run-c2:t-c2"] });
    assert.deepEqual(h.store.read(db => readOutcome(db, "run-c1:m-s2"))?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: 0, windowClosedAt: at(15) });
  } finally {
    h.close();
  }
});

test("owner rating on discovery scouts maps onto scout outcome rows, cells, and backfill", async () => {
  const ctx = openTeamHarness();
  let teams: TeamService | undefined;
  try {
    const scoutMemberId = randomUUID();
    const cwd = await prepareMemberWorkspace(ctx.f.run.workspace, scoutMemberId, ctx.head, ctx.f.config.teams?.commandPrefix);
    const scoutMember: TeamMember = {
      ...ctx.f.run.members[0]!,
      memberId: scoutMemberId,
      role: "scout",
      taskId: "s-rate",
      cwd,
      baseCommit: ctx.head,
      status: "stopped",
      report: { kind: "findings", summary: "Checked file", evidence: [{ source: "fifteen.ts#L1-L5", observation: "Five lines." }] },
    };
    ctx.f.run.members = [ctx.f.run.members[0]!, scoutMember];
    ctx.f.run.discovery = {
      revision: ctx.f.run.revision,
      summary: "Discovery",
      tasks: [{ id: "s-rate", title: "Rate me", instructions: "Read fifteen.ts", agentProfileId: "spark-high", status: "complete", memberId: scoutMemberId }],
    };
    ctx.outbox.flush([
      ev("run.created", ctx.f.run.id, at(0), { data: { projectId: ctx.f.run.projectId, purpose: "work" } }),
      ev("run.prepared", ctx.f.run.id, at(0), { data: { baseCommit: ctx.head } }),
      ev("discovery.accepted", ctx.f.run.id, at(1), { data: { parallelism: 2, scouts: [{ taskId: "s-rate", profileId: "spark-high", features: SCOUT_FEATURES }] } }),
      ev("member.started", ctx.f.run.id, at(2), { memberId: scoutMemberId, taskId: "s-rate", data: { role: "scout", purpose: "work", sessionId: scoutMember.sessionId, startedAt: at(2), baseCommit: ctx.head, provider: "codex", profileId: "spark-high", model: "m-scout" } }),
      ev("scout.completed", ctx.f.run.id, at(3), { memberId: scoutMemberId, taskId: "s-rate", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
    ]);

    const opened = ctx.open();
    teams = opened.teams;
    const stored = opened.scheduler.record(ctx.f.run.id);
    const requestId = randomUUID();
    const rated = teams.rateTask(ctx.f.run.id, "s-rate", { requestId, score: 5, note: "Pinpoint finding", expectedRevision: stored.run.revision });
    assert.equal(rated.ownerRating?.score, 5);
    assert.equal("ownerRating" in stored.run.discovery!.tasks[0]!, false, "discovery ratings stay off TeamRun so member prompts never see them");
    const prompt = teamPromptSpec(stored.run, "reviewer", undefined, undefined, "demo");
    assert.equal(JSON.stringify(prompt).includes("Pinpoint finding"), false, "rating note never enters member context");
    assert.equal(teams.rateTask(ctx.f.run.id, "s-rate", { requestId, score: 5, note: "Pinpoint finding" }).ownerRating?.score, 5);
    assert.throws(() => teams!.rateTask(ctx.f.run.id, "s-rate", { requestId, score: 2 }), /already used/);
    stored.run.revision += 1;
    assert.equal(teams.rateTask(ctx.f.run.id, "s-rate", { requestId, score: 5, note: "Pinpoint finding" }).ownerRating?.score, 5);
    assert.throws(() => teams!.rateTask(ctx.f.run.id, "s-rate", { requestId, score: 2 }), /already used/);
    stored.run.revision -= 1;
    await teams.idle();

    const row = ctx.store.read(db => readOutcome(db, `${ctx.f.run.id}:${scoutMemberId}`));
    assert.equal(row?.payload.ownerRating?.score, 5);
    assert.equal(JSON.stringify(row).includes("Pinpoint finding"), false, "rating note never enters ledger");
    const ownerScoreSql = ctx.store.read(db => db.get<{ owner_score: number | null }>("SELECT owner_score FROM outcomes WHERE outcome_id=?", `${ctx.f.run.id}:${scoutMemberId}`));
    assert.equal(ownerScoreSql?.owner_score, 5);

    const display = queryCells(ctx.store, { use: "display", sources: ["production"], by: ["profile"], role: "scout" }, { now: at(10) });
    assert.equal(display.cells.length, 1);
    const cell = display.cells[0]!;
    assert.deepEqual(cell.findings?.cited, { yes: 1, no: 0, unknown: 0, rate: 1, interval: wilsonInterval(1, 1) });
    assert.deepEqual(cell.findings?.rating, { mean: 5, n: 1 });

    const backfilled = backfillRun(stored.run, {
      ratings: stored.ratings,
      readFindings: stored.readFindings,
      epoch: () => 1,
      index: (cls, value) => `${cls}:${value}`,
    });
    const backfilledScout = backfilled.rows.find(item => item.memberId === scoutMemberId);
    assert.equal(backfilledScout?.payload.ownerRating?.score, 5);
  } finally {
    await teams?.close();
    await teams?.idle();
    ctx.close();
  }
});

test("rating retries follow publication of the sealed run and emit one owner event", async () => {
  const ctx = openTeamHarness();
  const { f } = ctx;
  f.run.status = "ready-for-review";
  f.run.tasks = [{ id: "work", title: "Work", instructions: "Edit", paths: ["a.ts"], dependsOn: [], revision: 1, reviewRounds: 0, status: "integrated" }];
  const { teams, scheduler } = ctx.open();
  const stored = scheduler.record(f.run.id);
  const request = { requestId: randomUUID(), score: 4 };
  const rate = () => teams.rateTask(f.run.id, "work", request);
  const eventKey = runEventKey("rating.recorded", f.run.id, [request.requestId]);
  const teamDir = join(f.config.stateDir, "teams");
  const originalOpen = fs.openSync;
  try {
    const before = structuredClone(stored.run.events);
    const restore = f.blockRecordWrites("team", f.run.id);
    try {
      assert.throws(rate);
      assert.equal(teams.get(f.run.id).tasks[0]!.ownerRating, undefined);
      assert.equal(stored.ratings?.[request.requestId], undefined);
      assert.deepEqual(stored.run.events, before);
      assert.ok(!stored.outbox?.some(event => event.key === eventKey));
    } finally { restore(); }
    assert.equal(f.readRecord<Stored>("team", f.run.id).ratings?.[request.requestId], undefined);
    fs.openSync = (...args) => {
      if (String(args[0]) === teamDir && args[1] === "r") throw new Error("Injected team directory sync failure");
      return originalOpen(...args);
    };
    syncBuiltinESMExports();
    assert.throws(rate, SealedDirectorySyncError);
    const published = f.readRecord<Stored>("team", f.run.id).ratings?.[request.requestId]?.result;
    assert.equal(published?.score, 4);
    assert.throws(rate, SealedDirectorySyncError);
    assert.equal(ctx.store.hasEvent(eventKey), false);
    fs.openSync = originalOpen;
    syncBuiltinESMExports();
    assert.deepEqual(rate().ownerRating, published);
    assert.equal(ctx.store.hasEvent(eventKey), true);
    const sealed = f.readRecord<Stored>("team", f.run.id);
    assert.deepEqual(sealed.run.tasks[0]!.ownerRating, published);
    assert.equal(sealed.run.events.filter(event => event.text === "The owner rated task work.").length, 1);
  } finally {
    fs.openSync = originalOpen;
    syncBuiltinESMExports();
    await teams.close();
    await teams.idle();
    ctx.close();
  }
});

test("the owner rating route resolves an explicit scout handle through task name collisions", async () => {
  const f = schedulerFixture();
  const scoutId = randomUUID();
  f.run.status = "ready-for-review";
  f.run.members[0]!.status = "stopped";
  f.run.tasks = ["shared", "scout-shared"].map(id => ({
    id, title: id, instructions: "Edit", paths: ["a.ts"], dependsOn: [], revision: 1, reviewRounds: 0, status: "integrated",
  }));
  f.run.discovery = { revision: 1, summary: "Discovery", tasks: [{ id: "shared", title: "Scout", instructions: "Read", status: "complete", memberId: scoutId }] };
  const host = await inProcessHost({ configure(config) {
    config.projects = f.config.projects;
    config.teams = f.config.teams;
    writeSealed(join(config.stateDir, "teams", `${f.run.id}.sealed`), readFileSync(config.keyFile), `team:${f.run.id}`, { run: f.run, prepared: true, fingerprint: "fixture", receipts: {} });
  } });
  try {
    const rate = async (handle: string) => host.fetchApi(`/teams/${f.run.id}/tasks/${encodeURIComponent(handle)}/rating`, "owner", { requestId: randomUUID(), score: 4, expectedRevision: (await host.fetchApi(`/teams/${f.run.id}`, "owner")).body.revision });
    const result = await rate("scout:shared");
    assert.equal(result.status, 200);
    assert.equal(result.body.memberId, scoutId);
    assert.equal(result.body.ownerRating.score, 4);
    assert.deepEqual(host.teams.get(f.run.id).tasks.map(task => task.ownerRating), [undefined, undefined]);
    assert.equal((await rate("scout:scout-shared")).status, 404);
    assert.equal((await rate("scout-shared")).body.id, "scout-shared");
  } finally {
    await host.stop();
    f.close();
  }
});

test("teamTaskPlanSchema accepts up to four unique uses and rejects duplicates or five entries", () => {
  const base = { id: "t1", title: "Task", instructions: "Use finding", paths: ["a.ts"], dependsOn: [] };
  assert.deepEqual(teamTaskPlanSchema.parse({ ...base, uses: ["s1", "step.0"] }).uses, ["s1", "step.0"]);
  assert.equal(teamTaskPlanSchema.safeParse({ ...base, uses: ["s1", "s1"] }).success, false);
  assert.equal(teamTaskPlanSchema.safeParse({ ...base, uses: ["s1", "s2", "s3", "s4", "s5"] }).success, false);
  assert.equal(teamTaskPlanSchema.safeParse({ ...base, uses: ["../bad"] }).success, false);
});

test("implementer cells and rollups stay unchanged while scout cells expose findings with decision masking on used", () => {
  const h = harness();
  try {
    const goalId = randomUUID();
    const implRow: OutcomeRow = {
      outcomeId: "run-old:m-impl", source: "production", projectRef: "", taskRef: "", areaRef: "", runId: "run-old", revision: 1,
      memberId: "m-impl", sessionId: null, attemptIndex: 1, inherited: false, role: "implementer", profileId: "impl-p",
      provider: "claude", model: "m-impl", effort: null, profileEpoch: 1, configId: null, experimentRef: null, kind: "feature",
      risk: "normal", featureVersion: 1, disposition: "integrated", exclusion: null, flags: [], integrated: 1, accepted: 1,
      acceptance: 1, firstPass: 1, held: null, startedAt: at(1), endedAt: at(2), frozenAt: at(3), holdUntil: null, runDeletedAt: null,
      payload: { projectId: "example", taskId: "t1", area: "core", featureMap: "default", goal: { id: goalId, cycle: 1 }, rounds: { run: 0, attributed: 0, unknown: 0 }, limitEvents: 0, costCoverage: "none" },
    };
    const legacyScoutRow: OutcomeRow = {
      ...implRow, outcomeId: "run-old:m-scout-old", memberId: "m-scout-old", role: "scout", profileId: "scout-p",
      provider: "codex", model: "m-scout", kind: "investigation", disposition: "completed",
      integrated: null, accepted: null, acceptance: null, firstPass: null, held: null, frozenAt: null,
      payload: { projectId: "example", taskId: "s-old", area: "none", featureMap: "default", goal: { id: goalId, cycle: 1 }, rounds: { run: 0, attributed: 0, unknown: 0 }, limitEvents: 0, costCoverage: "none" },
    };
    h.store.write(tx => {
      writeOutcome(tx, implRow);
      writeOutcome(tx, legacyScoutRow);
    });
    h.flush([
      ev("run.created", "run-2", at(10), { data: { projectId: "example", purpose: "work", goalId, goalCycle: 1 } }),
      ev("run.prepared", "run-2", at(10), { data: { baseCommit: BASE } }),
      ev("discovery.accepted", "run-2", at(11), { data: { parallelism: 2, scouts: [{ taskId: "s1", profileId: "scout-p", features: SCOUT_FEATURES }] } }),
      ev("member.started", "run-2", at(12), { memberId: "m-s1", taskId: "s1", data: { role: "scout", purpose: "work", sessionId: "s-1", startedAt: at(12), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", "run-2", at(13), { memberId: "m-s1", taskId: "s1", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
      ev("task.planned", "run-2", at(14), { taskId: "t2", data: { profileId: "impl-p", paths: ["a.ts"], uses: ["s1"], features: IMPL_FEATURES } }),
      ev("member.started", "run-2", at(15), { memberId: "m-t2", taskId: "t2", data: { role: "implementer", purpose: "work", sessionId: "s-2", startedAt: at(15), baseCommit: BASE, provider: "claude", profileId: "impl-p", model: "m-impl" } }),
      ev("task.integrated", "run-2", at(16), { memberId: "m-t2", taskId: "t2", data: { commit: COMMIT, headCommit: HEAD, baseCommit: BASE, diff: DIFF, uses: ["run-2:m-s1"] } }),
      ev("review.recorded", "run-2", at(17), { memberId: "m-rev", data: { verdict: "approved", headCommit: HEAD, baseCommit: BASE, reviewer: { provider: "codex", profileId: "rev", model: "m-rev" } } }),
      ev("rating.recorded", "run-2", at(18), { memberId: "m-s1", taskId: "s1", data: { score: 4 } }),
      ev("run.settled", "run-2", at(19), { parts: ["ready-for-review"], data: { status: "ready-for-review", summary: SUMMARY_COUNTS } }),
    ]);

    const implDisplay = queryCells(h.store, { use: "display", sources: ["production"], by: ["profile"], role: "implementer" }, { now: at(20) });
    assert.equal(implDisplay.cells.length, 1);
    assert.equal(implDisplay.cells[0]!.attempts, 2);
    assert.equal(implDisplay.cells[0]!.levels.integrated.rate, 1);
    assert.equal(implDisplay.cells[0]!.levels.accepted.rate, 1);
    assert.equal("findings" in implDisplay.cells[0]!, false, "implementer cells have no findings property");

    const scoutDisplay = queryCells(h.store, { use: "display", sources: ["production"], by: ["profile"], role: "scout" }, { now: at(20) });
    const sDisplay = scoutDisplay.cells[0]!;
    assert.equal(sDisplay.attempts, 2);
    assert.deepEqual(sDisplay.findings?.cited, { yes: 1, no: 0, unknown: 1, rate: 1, interval: wilsonInterval(1, 1) });
    assert.deepEqual(sDisplay.findings?.used, { yes: 1, no: 0, unknown: 1, rate: 1, interval: wilsonInterval(1, 1) });
    assert.deepEqual(sDisplay.findings?.rating, { mean: 4, n: 1 });

    const scoutDecision = queryCells(h.store, { use: "decision", sources: ["production"], by: ["profile"], role: "scout" }, { now: at(20) });
    const sDecision = scoutDecision.cells[0]!;
    assert.deepEqual(sDecision.findings?.cited, { yes: 1, no: 0, unknown: 1, rate: 1, interval: wilsonInterval(1, 1) });
    assert.deepEqual(sDecision.findings?.used, { yes: 0, no: 0, unknown: 2, rate: null, interval: null }, "used is display-only");
    assert.deepEqual(sDecision.findings?.rating, { mean: 4, n: 1 });

    const rollup = queryRollup(h.store, { kind: "goal", id: goalId }, { known: true, assessment: null });
    assert.equal("findings" in rollup.implementer[0]!, false);
    assert.equal(rollup.scout[0]!.findings?.cited.yes, 1);
    assert.equal(rollup.scout[0]!.findings?.used.yes, 1);

    const directQuery: CellQuery = { use: "display", sources: ["production"], by: [], role: "implementer" };
    assert.equal("findings" in buildCells([implRow], directQuery)[0]!, false);
  } finally {
    h.close();
  }
});

test("unsettled findings refuse ratings without consuming requestId, ambiguous read steps require canonical handles, and backfill covers read-pool scouts", async () => {
  const ctx = openTeamHarness();
  let teams: TeamService | undefined;
  try {
    const pm1 = ctx.f.run.members[0]!;
    const pm2: TeamMember = { ...pm1, memberId: randomUUID(), sessionId: randomUUID() };
    const mA = randomUUID();
    const mB = randomUUID();
    ctx.f.run.members = [pm1, pm2, { ...pm1, memberId: mA, role: "scout", taskId: readStepTaskId(pm1.memberId, "dup"), status: "stopped" }, { ...pm1, memberId: mB, role: "scout", taskId: readStepTaskId(pm2.memberId, "dup"), status: "stopped" }];
    ctx.f.run.discovery = {
      revision: 1,
      summary: "Discovery",
      tasks: [{ id: "s-pending", title: "Pending", instructions: "Wait", agentProfileId: "spark-high", status: "pending" }],
    };
    const opened = ctx.open();
    teams = opened.teams;
    const stored = opened.scheduler.record(ctx.f.run.id);
    const reqId = randomUUID();
    assert.throws(() => teams!.rateTask(ctx.f.run.id, "s-pending", { requestId: reqId, score: 4 }), /must complete/);
    assert.equal(stored.ratings?.[reqId], undefined, "refused rating does not consume requestId");

    assert.equal(teams.readPool.admit(stored, {
      requestId: pm1.memberId,
      requester: { role: "project-manager", memberId: pm1.memberId },
      request: { kind: "read", summary: "First read", phases: [{ id: "p1", steps: [{ id: "dup", title: "Dup 1", instructions: "Read", output: "findings", agentProfileId: "spark-high" }] }] },
    }).ok, true);
    assert.equal(teams.readPool.admit(stored, {
      requestId: pm2.memberId,
      requester: { role: "project-manager", memberId: pm2.memberId },
      request: { kind: "read", summary: "Second read", phases: [{ id: "p1", steps: [{ id: "dup", title: "Dup 2", instructions: "Read empty.ts", output: "findings", agentProfileId: "spark-high" }] }] },
    }).ok, true);

    const canonicalA = readStepTaskId(pm1.memberId, "dup");
    assert.throws(() => teams!.rateTask(ctx.f.run.id, canonicalA, { requestId: reqId, score: 4 }), /must settle/);
    assert.equal(stored.ratings?.[reqId], undefined);

    assert.equal(teams.readPool.markStarted(stored, pm1.memberId, "dup", mA).ok, true);
    assert.equal(teams.readPool.markStarted(stored, pm2.memberId, "dup", mB).ok, true);
    assert.equal(teams.readPool.settleResult(stored, mA, { kind: "read-result", output: "findings", partial: false, summary: "A", evidence: [{ source: "fifteen.ts", observation: "Exists" }] }, randomUUID()).ok, true);
    assert.equal(teams.readPool.settleResult(stored, mB, { kind: "read-result", output: "findings", partial: false, summary: "B", evidence: [{ source: "fifteen.ts", observation: "Exists" }] }, randomUUID()).ok, true);

    assert.throws(() => teams!.rateTask(ctx.f.run.id, "dup", { requestId: reqId, score: 5 }), /canonical read task ID/);
    const reqA = randomUUID();
    const reqB = randomUUID();
    assert.equal(teams.rateTask(ctx.f.run.id, canonicalA, { requestId: reqA, score: 5, note: "First", expectedRevision: stored.run.revision }).ownerRating?.score, 5);
    assert.equal(teams.rateTask(ctx.f.run.id, canonicalA, { requestId: reqB, score: 1, note: "Second", expectedRevision: stored.run.revision }).ownerRating?.score, 1);
    const replayA = teams.rateTask(ctx.f.run.id, canonicalA, { requestId: reqA, score: 5, note: "First" });
    assert.equal(replayA.ownerRating?.score, 5, "retrying request A returns A's recorded rating");
    assert.equal(replayA.ownerRating?.note, "First");
    stored.run.tasks = [{ id: "shared", title: "Impl", instructions: "Edit", paths: ["fifteen.ts"], dependsOn: [], revision: 1, reviewRounds: 0, status: "integrated", memberId: randomUUID() }];
    const sharedScoutMember = randomUUID();
    stored.run.discovery = { revision: 1, summary: "D", tasks: [{ id: "shared", title: "Scout", instructions: "Read", status: "complete", memberId: sharedScoutMember }] };
    assert.equal(teams.rateTask(ctx.f.run.id, "scout-shared", { requestId: randomUUID(), score: 4, expectedRevision: stored.run.revision }).ownerRating?.score, 4);
    assert.equal(stored.run.tasks[0]!.ownerRating, undefined, "scout-shared targets the discovery scout rather than the implementer task");
    stored.run.goal = { id: randomUUID(), cycle: 1, statement: "Goal", successCriteria: "Done", nonGoals: [], allowedPaths: ["."], evidence: [], previousWork: [], deadlineAt: at(50), maxMembers: 10 };
    assert.deepEqual(resolveTaskFindingRefs(stored.run, ["dup", "private.ts", "future-scout", `${stored.run.id}:${randomUUID()}`]), []);
    assert.deepEqual(resolveTaskFindingRefs(stored.run, [canonicalA, mB]), [`${stored.run.id}:${mA}`, `${stored.run.id}:${mB}`]);

    const backfilled = backfillRun(stored.run, {
      readFindings: stored.readFindings,
      epoch: () => 1,
      index: (cls, value) => `${cls}:${value}`,
    });
    const rowA = backfilled.rows.find(item => item.memberId === mA);
    assert.equal(rowA?.disposition, "completed");
    assert.equal(rowA?.payload.ownerRating?.score, 1);
  } finally {
    await teams?.close();
    await teams?.idle();
    ctx.close();
  }
});

test("out-of-order cross-run flush, standalone cancellation, owner exclusion changes, and un-admitted read scouts stay consistent", () => {
  const h = harness();
  try {
    const goalId = randomUUID();
    h.flush([
      ev("run.created", "run-c1", at(0), { data: { projectId: "example", purpose: "work", goalId, goalCycle: 1 } }),
      ev("run.prepared", "run-c1", at(0), { data: { baseCommit: BASE } }),
      ev("discovery.accepted", "run-c1", at(1), { data: { parallelism: 2, scouts: [{ taskId: "s1", profileId: "scout-p", features: SCOUT_FEATURES }, { taskId: "s2", profileId: "scout-p", features: SCOUT_FEATURES }] } }),
      ev("member.started", "run-c1", at(2), { memberId: "m-s1", taskId: "s1", data: { role: "scout", purpose: "work", sessionId: "s1", startedAt: at(2), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("member.started", "run-c1", at(2), { memberId: "m-s2", taskId: "s2", data: { role: "scout", purpose: "work", sessionId: "s2", startedAt: at(2), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("run.created", "run-c2", at(3), { data: { projectId: "example", purpose: "work", goalId, goalCycle: 2 } }),
      ev("run.prepared", "run-c2", at(3), { data: { baseCommit: BASE } }),
      ev("task.planned", "run-c2", at(4), { taskId: "t2", data: { profileId: "impl-p", paths: ["a.ts"], uses: ["run-c1:m-s1"], features: IMPL_FEATURES } }),
      ev("member.started", "run-c2", at(5), { memberId: "m-t2", taskId: "t2", data: { role: "implementer", purpose: "work", sessionId: "t2", startedAt: at(5), baseCommit: BASE, provider: "claude", profileId: "impl-p", model: "m-impl" } }),
      ev("task.integrated", "run-c2", at(6), { memberId: "m-t2", taskId: "t2", data: { commit: COMMIT, headCommit: HEAD, baseCommit: BASE, diff: DIFF, uses: ["run-c1:m-s1"] } }),
      ev("review.recorded", "run-c2", at(7), { memberId: "m-rev", data: { verdict: "approved", headCommit: HEAD, baseCommit: BASE, reviewer: { provider: "codex", profileId: "rev", model: "m-rev" } } }),
      ev("run.settled", "run-c2", at(8), { parts: ["ready-for-review"], data: { status: "ready-for-review", summary: SUMMARY_COUNTS } }),
    ]);

    h.flush([
      ev("scout.completed", "run-c1", at(9), { memberId: "m-s1", taskId: "s1", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
      ev("scout.completed", "run-c1", at(9), { memberId: "m-s2", taskId: "s2", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
    ]);

    assert.deepEqual(h.store.read(db => readOutcome(db, "run-c1:m-s1"))?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: 1, usedByTasks: ["run-c2:t2"] });
    assert.deepEqual(h.store.read(db => readOutcome(db, "run-c1:m-s2"))?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: 0, windowClosedAt: at(8) });

    const beforeReplay = h.store.read(db => [readOutcome(db, "run-c1:m-s1"), readOutcome(db, "run-c1:m-s2")]);
    const projector = outcomeProjector(h.store);
    const replayEvents = h.store.events({ runId: "run-c2", kinds: ["review.recorded", "run.settled"], after: 0, limit: 10 }).events;
    h.store.write(tx => { for (const event of replayEvents) projector.project(tx, event); });
    assert.deepEqual(h.store.read(db => [readOutcome(db, "run-c1:m-s1"), readOutcome(db, "run-c1:m-s2")]), beforeReplay, "cross-run projection is idempotent");

    h.flush([
      ev("run.created", "run-cancel", at(10), { data: { projectId: "example", purpose: "work" } }),
      ev("run.prepared", "run-cancel", at(10), { data: { baseCommit: BASE } }),
      ev("discovery.accepted", "run-cancel", at(11), { data: { parallelism: 1, readRequestId: "pm-1", features: SCOUT_FEATURES, readTaskIds: ["read-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], scouts: [{ taskId: "s-c", profileId: "scout-p", features: SCOUT_FEATURES }] } }),
      ev("member.started", "run-cancel", at(12), { memberId: "m-sc", taskId: "s-c", data: { role: "scout", purpose: "work", sessionId: "sc", startedAt: at(12), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", "run-cancel", at(13), { memberId: "m-sc", taskId: "s-c", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
      ev("member.started", "run-cancel", at(14), { memberId: "m-unadmitted", taskId: "read-0123456789abcdef0123456789abcdef", data: { role: "scout", purpose: "work", sessionId: "su", startedAt: at(14), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("run.settled", "run-cancel", at(15), { parts: ["cancelled"], data: { status: "cancelled", summary: SUMMARY_COUNTS } }),
    ]);
    assert.deepEqual(h.store.read(db => readOutcome(db, "run-cancel:m-sc"))?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: 0, windowClosedAt: at(15) });
    assert.equal(h.store.read(db => readOutcome(db, "run-cancel:m-unadmitted"))?.flags.includes("gap"), true, "un-admitted read scout does not inherit an unrelated read admission");

    const tightGoal = randomUUID();
    h.flush([
      ev("run.created", "run-g1", at(16), { data: { projectId: "example", purpose: "work", goalId: tightGoal, goalCycle: 1 } }),
      ev("run.prepared", "run-g1", at(16), { data: { baseCommit: BASE } }),
      ev("discovery.accepted", "run-g1", at(16), { data: { parallelism: 1, scouts: [{ taskId: "s-g", profileId: "scout-p", features: SCOUT_FEATURES }] } }),
      ev("member.started", "run-g1", at(16), { memberId: "m-sg", taskId: "s-g", data: { role: "scout", purpose: "work", sessionId: "sg", startedAt: at(16), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", "run-g1", at(16), { memberId: "m-sg", taskId: "s-g", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
      ev("run.created", "run-g3", at(19), { data: { projectId: "example", purpose: "work", goalId: tightGoal, goalCycle: 3 } }),
      ev("run.settled", "run-g3", at(19), { parts: ["no-change"], data: { status: "no-change", summary: SUMMARY_COUNTS } }),
      ev("run.created", "run-g2", at(17), { data: { projectId: "example", purpose: "work", goalId: tightGoal, goalCycle: 2 } }),
      ev("run.settled", "run-g2", at(18), { parts: ["no-change"], data: { status: "no-change", summary: SUMMARY_COUNTS } }),
    ]);
    assert.equal(h.store.read(db => readOutcome(db, "run-g1:m-sg"))?.payload.finding?.windowClosedAt, at(18), "earlier cycle-2 settlement tightens a later cycle-3 windowClosedAt");

    h.flush([
      ev("run.created", "run-excl", at(20), { data: { projectId: "example", purpose: "work" } }),
      ev("run.prepared", "run-excl", at(20), { data: { baseCommit: BASE } }),
      ev("discovery.accepted", "run-excl", at(21), { data: { parallelism: 1, scouts: [{ taskId: "s-e", profileId: "scout-p", features: SCOUT_FEATURES }] } }),
      ev("member.started", "run-excl", at(22), { memberId: "m-se", taskId: "s-e", data: { role: "scout", purpose: "work", sessionId: "se", startedAt: at(22), baseCommit: BASE, provider: "codex", profileId: "scout-p", model: "m-scout" } }),
      ev("scout.completed", "run-excl", at(23), { memberId: "m-se", taskId: "s-e", data: { finding: { cited: 1, citations: 1, checked: 1, failed: 0 } } }),
      ev("task.planned", "run-excl", at(24), { taskId: "t-e", data: { profileId: "impl-p", paths: ["a.ts"], uses: ["run-excl:m-se"], features: IMPL_FEATURES } }),
      ev("member.started", "run-excl", at(25), { memberId: "m-te", taskId: "t-e", data: { role: "implementer", purpose: "work", sessionId: "te", startedAt: at(25), baseCommit: BASE, provider: "claude", profileId: "impl-p", model: "m-impl" } }),
      ev("task.integrated", "run-excl", at(26), { memberId: "m-te", taskId: "t-e", data: { commit: COMMIT, headCommit: HEAD, baseCommit: BASE, diff: DIFF, uses: ["run-excl:m-se"] } }),
    ]);
    const excluded = ownerSignal(h.store, { action: "record", kind: "exclusion", requestId: randomUUID(), runId: "run-excl", memberId: "m-te", reason: "wrong-target" }, at(27));
    h.flush([ev("review.recorded", "run-excl", at(28), { memberId: "m-rev", data: { verdict: "approved", headCommit: HEAD, baseCommit: BASE, reviewer: { provider: "codex", profileId: "rev", model: "m-rev" } } })]);
    assert.equal(h.store.read(db => readOutcome(db, "run-excl:m-se"))?.payload.finding?.used, null, "excluded implementer does not mark scout used");

    ownerSignal(h.store, { action: "withdraw", kind: "exclusion", signalId: excluded.signal.signalId }, at(29));
    assert.deepEqual(h.store.read(db => readOutcome(db, "run-excl:m-se"))?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: 1, usedByTasks: ["t-e"] });

    ownerSignal(h.store, { action: "record", kind: "exclusion", requestId: randomUUID(), runId: "run-excl", memberId: "m-te", reason: "wrong-target" }, at(30));
    assert.deepEqual(h.store.read(db => readOutcome(db, "run-excl:m-se"))?.payload.finding, { cited: 1, citations: 1, checked: 1, failed: 0, used: null });
  } finally {
    h.close();
  }
});
