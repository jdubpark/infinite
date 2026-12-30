import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memberLimit, recordedTeamReportEnvelopeSchema, type TeamMember, type TeamReport } from "../packages/host/src/team-types.js";
import { assignment } from "../packages/host/src/team-kernel.js";
import { readStepTaskId, workerReadReportGuard } from "../packages/host/src/team-read-pool.js";
import { resolveTaskFindingRefs, resolveTaskFindings } from "../packages/host/src/outcome-findings.js";
import { readsStateSchema, type ReadStepState } from "../packages/host/src/read-phases.js";
import { createTeamReportRoute } from "../packages/host/src/worker-team-report.js";
import { createEntryRoute } from "../packages/host/src/team-entry-route.js";
import { ingestRunEntries, type IngestDeps } from "../packages/host/src/team-entry-ingest.js";
import { checkCredentials } from "../packages/host/src/sprites/guest-credentials.js";
import type { Stored, TeamServiceOptions } from "../packages/host/src/teams.js";
import type { ReadRequest } from "../packages/host/src/read-request.js";
import { Blackboard } from "../packages/host/src/evidence/blackboard.js";
import { listForMember, readMemberScope } from "../packages/host/src/evidence/entry-reads.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { memberEntryId, memberEntryPostSchema } from "../packages/host/src/evidence/member-entry.js";
import { TeamStopRefused } from "../packages/host/src/manager.js";
import { STOP_REFUSED_REASON, STOP_REFUSAL_BACKOFF_MS } from "../packages/host/src/stall-recovery.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { limitLineup } from "./team-fixture.js";

function openPool(otherReaders: readonly number[] = [], options?: TeamServiceOptions, f = schedulerFixture()) {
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
  let teams = f.openTeam(options);
  const scheduler = () => teams as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
  let stored = scheduler().record(f.run.id);
  const restart = async () => {
    await teams.close(); await teams.idle();
    teams = f.openTeam(options);
    stored = scheduler().record(f.run.id);
  };
  const tick = async (blockCode?: string) => {
    await scheduler().step(stored);
    await waitFor(async () => !stored.pending || stored.run.status === "blocked", Boolean, 30000);
    if (blockCode) assert.deepEqual([stored.run.status, stored.run.blockCode], ["blocked", blockCode]);
    else assert.notEqual(stored.run.status, "blocked", stored.run.reason);
  };
  const report = (member: TeamMember, report: TeamReport) =>
    f.report(member.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: member.memberId, revision: member.revision, report });
  const nextReader = async () => waitFor(async () => {
    await tick();
    return stored.run.members.find(member => member.role === "scout" && member.status === "running");
  }, Boolean);
  const close = async () => { await teams.close(); await teams.idle(); f.close(); };
  return { f, get teams() { return teams; }, get stored() { return stored; }, neighbors: neighbors.map(id => scheduler().record(id).run), tick, report, nextReader, restart, close };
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

function readModules(ids: string[], concurrency: number): ReadRequest {
  return { ...smallRead, concurrency, phases: [{ id: "inspect", steps: ids.map(id => ({
    id, title: id, instructions: `Inspect module ${id}.`, output: "findings", effort: "small",
  })) }] };
}

const findings: TeamReport = { kind: "findings", summary: "Checked the module.", evidence: [{ source: "source", observation: "The module exports a function." }] };

const sprite = ["fm2", "r".repeat(20)].join("_");
const token = ["sk", "q".repeat(24)].join("-");
const rejectedRead = { ...smallRead, phases: [{ id: "discarded-phase", steps: [
  { ...smallRead.phases[0]!.steps[0]!, id: "discarded-step", instructions: `Inspect ${sprite}` },
] }] };

function reportingPool(h = openPool()) {
  const { f } = h;
  h.stored.run.goal!.maxMembers = 5;
  const saved = () => f.readRecord<Stored>("team", f.run.id);
  const clean = (journal?: unknown) => {
    const state = JSON.stringify([journal, saved(), f.launches]);
    for (const value of [sprite, token, "discarded-"]) assert.ok(!state.includes(value));
  };
  const next = async (role: TeamMember["role"]) => {
    const member = await waitFor(async () => {
      await h.tick();
      return h.stored.run.members.find(item => item.status === "running" && item.role === role);
    }, Boolean, 30000);
    assert.ok(member);
    assert.equal(f.launches.at(-1)?.requestId, member.sessionId);
    const filename = member.role === "scout" && f.run.provider === "codex"
      ? `infinite-team-context-${member.memberId}.json` : "infinite-team-context.json";
    const context = JSON.parse(readFileSync(join(member.cwd, ".git", filename), "utf8"));
    checkCredentials({ prompt: f.launches.at(-1)!.prompt, context });
    clean(context);
    return member;
  };
  const submit = async (member: TeamMember, report: TeamReport, blockCode?: string) => {
    const team = assignment(member), { runId, memberId, revision } = team;
    const { status } = await f.manager.state(member.sessionId);
    const route = createTeamReportRoute({ runDir: f.config.runDir, session: {
      id: member.sessionId, team, provider: f.run.provider, projectId: f.run.projectId, cwd: member.cwd,
      title: member.title, status, createdAt: f.run.createdAt, initialPrompt: member.prompt, context: "", contextVersion: 0,
    } }, f.key, {
      running: () => status === "running", receipt: () => undefined,
      readRefusal: workerReadReportGuard(f.config.stateDir, f.key, team, member.sessionId),
      record: value => f.report(member.sessionId, value),
    });
    await route({ requestId: randomUUID(), runId, memberId, revision, report });
    const journal = f.manager.events(member.sessionId, 0, 10, new Set(["team-report"])).events;
    assert.equal(journal.length, 1);
    await h.tick(blockCode);
    clean(journal);
    return recordedTeamReportEnvelopeSchema.parse(journal[0]!.data).report;
  };
  return { h, saved, next, submit, clean };
}

test("the manager corrects a refused read once, plans with existing evidence next and blocks on the third refusal", async t => {
  const { h, saved, next, submit } = reportingPool();
  t.after(h.close);
  const first = h.stored.run.members[0]!;
  assert.deepEqual(await submit(first, rejectedRead), {
    kind: "plan-credential-refusal", field: "read.phases[1].steps[1].instructions", credential: "Sprite token",
  });
  assert.equal(saved().run.reads, undefined);
  assert.equal(saved().readSpecs, undefined);
  await h.restart();
  const correction = await next("project-manager");
  assert.match(correction.contextFeedback!, /Correct your read request.*instructions.*Sprite token/);
  assert.deepEqual(await submit(correction, smallRead), smallRead);
  await submit(await next("scout"), findings);
  await submit(await next("project-manager"), { ...smallRead, summary: token });
  await h.restart();
  const final = await next("project-manager");
  assert.match(final.contextFeedback!, /Plan using the evidence already available.*summary.*access token/);
  await submit(final, rejectedRead, "read-corrections-exhausted");
  assert.equal(saved().run.members.filter(member => member.readRefused).length, 3);
  assert.equal(saved().run.reads?.requests.length, 1);
  assert.equal(saved().run.credentialCorrections, undefined);
});

test("a scout lead can correct a refused child request within its funded attempts", async t => {
  const { h, saved, next, submit } = reportingPool();
  t.after(h.close);
  const request = readModules(["lead"], 1);
  request.phases[0]!.steps[0]!.lead = { maxAttempts: 4 };
  await submit(h.stored.run.members[0]!, request);
  const lead = await next("scout");
  await submit(lead, rejectedRead);
  assert.equal(saved().run.reads?.requests.length, 1);
  assert.equal(lead.readRefused, true);
  const retry = await next("scout");
  assert.equal(retry.taskId, lead.taskId);
  assert.match(retry.contextFeedback!, /instructions.*Sprite token/);
  await submit(retry, smallRead);
  assert.equal(saved().run.reads?.requests[1]?.depth, 2);
  await submit(await next("scout"), findings);
  const returning = await next("scout");
  assert.equal(returning.taskId, lead.taskId);
  await submit(returning, findings);
  assert.equal(saved().run.reads?.requests[0]?.status, "ended");
});

test("a returning lead sees its readers and only the findings that overlap its read paths", async t => {
  const f = schedulerFixture();
  f.run.provider = "codex";
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
  const entries = new Blackboard(store);
  const { h, next, submit } = reportingPool(openPool([], { entries }, f));
  t.after(async () => { await h.close(); store.close(); });
  const run = h.stored.run;
  run.blackboard = { tools: true };
  run.goal!.maxMembers = 20;
  const request = readModules(["other", "lead"], 1);
  request.phases.push({ id: "verify", steps: readModules(["peer"], 1).phases[0]!.steps });
  const step = request.phases[0]!.steps[1]!;
  step.lead = { maxAttempts: 6 };
  step.paths = ["src/api"];
  await submit(run.members[0]!, request);
  const other = await next("scout");
  await submit(other, { ...findings, summary: "Separate module", evidence: [{ source: "docs", observation: "Other evidence. ".repeat(35) }] });
  const lead = await next("scout");
  await submit(lead, rejectedRead);
  const retry = await next("scout");
  const nested = readModules(["lead", "peer"], 1);
  nested.phases[0]!.steps[1]!.instructions = "Read the internal module for the lead.";
  await submit(retry, nested);
  const children = [];
  for (const path of ["src/api/index.ts", "src/unrelated.ts"]) {
    const reader = await next("scout");
    children.push(reader.memberId);
    const entry = memberEntryPostSchema.parse({ kind: "finding", paths: [path], summary: path, body: { items: findings.evidence } });
    const envelope = { op: "post" as const, runId: run.id, memberId: reader.memberId, revision: reader.revision,
      requestId: memberEntryId(reader, entry), entry };
    assert.equal(entries.ingest(run, reader, [{ seq: 1, at: run.createdAt, envelope }], []).stored, 1);
    await submit(reader, findings);
  }
  const returning = await next("scout");
  assert.equal(returning.taskId, lead.taskId);
  const read = (path: string) => JSON.parse(readFileSync(join(returning.cwd, path), "utf8"));
  const view = read(`.git/infinite-team-context-${returning.memberId}.json`);
  const ids = view.memberReports.map((report: TeamMember) => report.memberId);
  for (const id of [lead.memberId, retry.memberId, ...children]) assert.ok(ids.includes(id));
  assert.ok(!ids.includes(other.memberId));
  assert.ok(read(view.additionalReportsPath).memberReports.some((report: TeamMember) => report.memberId === other.memberId));
  assert.deepEqual(view.entries.heads.map((head: { summary: string }) => head.summary), ["src/api/index.ts"]);
  store.read(db => {
    const scope = readMemberScope(db, returning.memberId)!;
    assert.deepEqual(listForMember(db, scope, {}).heads.map(head => head.summary), ["src/api/index.ts"]);
  });
  await submit(returning, findings);
  const peer = await next("scout");
  assert.equal(peer.cwd, returning.cwd);
  const peerView = read(`.git/infinite-team-context-${peer.memberId}.json`);
  for (const id of children) assert.ok(!peerView.memberReports.some((report: TeamMember) => report.memberId === id));
  await submit(peer, findings);
  const planner = await next("project-manager");
  const planView = JSON.parse(readFileSync(join(planner.cwd, ".git/infinite-team-context.json"), "utf8"));
  const reportFor = (id: string) => planView.memberReports.find((report: TeamMember) => report.memberId === id && report.report);
  const child = reportFor(children[0]!);
  assert.equal(reportFor(returning.memberId).taskId, lead.taskId);
  await submit(planner, {
    kind: "plan", summary: "Update the API",
    brief: { title: "Fix API", problem: "Incomplete API", evidence: findings.evidence, dataShape: "Module",
      acceptance: ["The API loads"], expectedOutcome: "The API loads", uiChanges: false },
    tasks: [{ id: "api", title: "Fix API", instructions: "Update the API", paths: ["src/api/index.ts"], dependsOn: [], uses: ["peer", "missing", child.taskId] }],
  });
  const worker = await next("implementer");
  const context = JSON.parse(readFileSync(join(worker.cwd, ".git/infinite-team-context.json"), "utf8"));
  const reports = context.memberReports.map((report: TeamMember) => report.memberId);
  assert.ok(reports.includes(peer.memberId), "the planner's pathless read takes precedence over a nested step with the same name");
  assert.ok(reports.includes(returning.memberId), "a missing reference keeps path evidence alongside the citations");
  assert.ok(reports.includes(child.memberId), "the stable task ID selects a nested step");
  assert.ok(!reports.includes(children[1]));
  assert.ok(!reports.includes(other.memberId));
  assert.deepEqual(resolveTaskFindingRefs(run, ["lead", lead.taskId, "peer", child.taskId]),
    [returning.memberId, peer.memberId, child.memberId].map(id => `${run.id}:${id}`));
  assert.match(planner.prompt, /"uses".*taskId from memberReports/);
});

test("a read citation selects its request and revision before it looks for a report", t => {
  const f = schedulerFixture();
  t.after(f.close);
  const run = f.run;
  run.revision = 3;
  const completed = (id: string, key: string): ReadStepState => ({
    id, key: key.repeat(64), status: "complete", memberIds: [randomUUID()], output: randomUUID(),
  });
  const request = (revision: number, depth: number, id: string, ...phases: ReadStepState[][]) => ({
    id, revision, depth, requester: { role: depth === 1 ? "project-manager" : "scout-lead", memberId: id },
    digest: "a".repeat(64), status: "ended", phases: phases.map((steps, i) => ({ id: "p" + i, status: "settled", steps })),
  });
  const prior = randomUUID(), planner = randomUUID(), lead = completed("lead", "a"), earlierLead = completed("prior", "3");
  const older = completed("shared", "b"), child = completed("failed", "c"), item = completed("audit.0", "d");
  const stable = readStepTaskId(prior, older.id);
  const nested = request(3, 2, lead.memberIds[0]!, [child, completed("audit", "e"), completed(stable, "f")]);
  run.reads = readsStateSchema.parse({ v: 1, requests: [
    request(1, 1, prior, [older, completed("stale", "a")]),
    request(2, 1, randomUUID(), [earlierLead]),
    request(2, 2, earlierLead.memberIds[0]!, [completed("shared", "4")]),
    request(3, 1, planner, [lead, { ...completed("list", "b"), list: true, items: 1 }], [
      { id: "failed", key: "1".repeat(64), status: "failed", memberIds: [randomUUID()] },
      { id: "stale", key: "2".repeat(64), status: "failed", memberIds: [randomUUID()] },
    ], [
      { id: "audit", key: item.key, status: "expanded", memberIds: [], forEach: { source: "list", maxItems: 1, truncated: 0 } },
      { ...item, item: 0 },
    ]),
    nested,
  ] });
  for (const id of ["failed", "stale", "audit", "shared"]) {
    assert.deepEqual(resolveTaskFindings(run, [id]), { refs: [], unresolved: true }, id);
  }
  const ref = (step: ReadStepState) => run.id + ":" + step.memberIds[0];
  assert.deepEqual(resolveTaskFindings(run, ["failed", "audit.0", stable, readStepTaskId(nested.id, child.id)]),
    { refs: [ref(item), ref(older), ref(child)], unresolved: true });
});

test("a refused partial result or legacy finding spends the scout retry and fails only the exhausted step", async t => {
  const { h, saved, next, submit } = reportingPool();
  t.after(h.close);
  const request = readModules(["list", "legacy"], 1);
  request.phases[0]!.steps[0]!.output = "list";
  await submit(h.stored.run.members[0]!, request);
  const list = await next("scout");
  const bad = await submit(list, { kind: "read-result", output: "list", partial: true, summary: "Pending",
    items: [{ key: "discarded-key", title: "Candidate", source: sprite }] });
  assert.deepEqual(bad, { kind: "plan-credential-refusal", field: "readResult.items[1].source", credential: "Sprite token" });
  assert.equal(saved().readFindings, undefined);
  await h.restart();
  const retry = await next("scout");
  assert.equal(retry.taskId, list.taskId);
  assert.match(retry.contextFeedback!, /items\[1\].source.*Sprite token/);
  const corrected: TeamReport = { kind: "read-result", output: "list", partial: true, summary: "First file",
    items: [{ key: "first", title: "First", source: "source" }] };
  await submit(retry, corrected);
  assert.deepEqual(Object.values(saved().readFindings!)[0]?.result, corrected);
  const scout = await next("scout");
  const legacy: TeamReport = { kind: "findings", summary: "discarded-summary", evidence: [{ source: "source", observation: token }] };
  const withoutRecord = workerReadReportGuard(h.f.config.runDir, h.f.key, assignment(scout), scout.sessionId);
  assert.deepEqual(withoutRecord(legacy), await submit(scout, legacy));
  await h.restart();
  const last = await next("scout");
  assert.match(last.contextFeedback!, /evidence\[1\].observation.*access token/);
  await submit(last, { ...findings, kind: "read-result", output: "findings", partial: false, notes: { open: [sprite] } });
  const steps = saved().run.reads!.requests[0]!.phases[0]!.steps;
  assert.deepEqual(steps.map(step => [step.status, step.memberIds.length]), [["partial", 2], ["failed", 2]]);
  assert.match((await next("project-manager")).contextFeedback!, /notes.open\[1\].*Sprite token/);
});

test("the read guard leaves reports from members outside read steps alone", t => {
  const h = openPool();
  t.after(h.close);
  const { f } = h;
  for (const role of ["scout", "implementer", "integrator", "reviewer"] as const) {
    const member = { ...f.run.members[0]!, role, taskId: `read-${"a".repeat(32)}` };
    f.writeRecord("team", f.run.id, { run: { ...f.run, members: [member] } });
    const guard = workerReadReportGuard(f.config.stateDir, f.key, assignment(member), member.sessionId);
    assert.equal(guard({ kind: "blocked", summary: token }), undefined);
    assert.equal(guard({ kind: "question", question: sprite, options: [] }), undefined);
  }
});

for (const kind of ["blocked", "question", "capped evidence"] as const) {
  test(`a scout's refused ${kind} fails one step and the manager continues without the text`, async t => {
    const { h, submit, next, saved, clean } = reportingPool();
    t.after(h.close);
    h.stored.run.blackboard = { tools: true };
    await submit(h.stored.run.members[0]!, smallRead);
    const scout = await next("scout");
    if (kind === "capped evidence") {
      const entry = memberEntryPostSchema.parse({ kind: "finding", summary: "discarded-summary",
        body: { items: [{ source: "discarded-source", observation: sprite }] } });
      const { runId, memberId, revision, sessionId } = scout;
      const post = { op: "post", runId, memberId, revision, requestId: memberEntryId(scout, entry), entry };
      const route = createEntryRoute({
        team: assignment(scout), readRun: () => saved().run, running: () => true, reported: () => false,
        own: () => ({ token: "", url: "" }), reader: () => assert.fail("unexpected entry read"),
        append: (type, data) => h.f.post(sessionId, type, data),
      });
      assert.throws(() => route.handle(post), { status: 422, message: /entry-secret.*Sprite token/ });
      assert.equal(h.f.manager.events(sessionId, 0, 10, new Set(["team-entry"])).events.length, 0);
      h.f.post(sessionId, "team-entry", post);
      let writes = 0;
      let refused: readonly string[] = [];
      ingestRunEntries(h.stored.run, { members: [scout], events: h.f.manager.events, done: new Set(),
        entries: {
          ingest(_run: unknown, _member: unknown, posts: readonly unknown[], _reads: readonly unknown[], refusedIds?: readonly string[]) {
            writes += posts.length;
            refused = refusedIds ?? [];
            return { result: "stored", stored: 0, dropped: 0, invalid: 0, unresolvedSupersedes: 0, kept: new Set() };
          },
        } as unknown as IngestDeps["entries"] });
      assert.ok(scout.entryCursor);
      assert.equal(writes, 0);
      assert.deepEqual(refused, [post.requestId]);
      await h.tick();
      const progress = saved().run.members.at(-1)!.readProgress;
      assert.ok(progress);
      assert.equal(progress.entryId, undefined);
      assert.deepEqual(progress.evidence, []);
      clean();
      await h.restart();
      h.stored.run.members.at(-1)!.startedAt = new Date(Date.now() - 11 * 60000).toISOString();
      await h.tick();
    } else {
      const journal = await submit(scout, kind === "blocked" ? { kind, summary: `discarded-summary ${sprite}` }
        : { kind, question: `discarded-question ${sprite}`, options: ["discarded-option"] });
      assert.equal(journal.kind, kind);
      assert.deepEqual(saved().run.members.find(member => member.memberId === scout.memberId)?.report, journal);
    }
    const manager = await next("project-manager");
    const { run, readFindings } = saved();
    const request = run.reads!.requests[0]!, step = request.phases[0]!.steps[0]!;
    assert.deepEqual([request.status, step.status, step.memberIds, step.output], ["ended", "failed", [scout.memberId], undefined]);
    const finding = readFindings![`${request.id}:${step.id}`]!;
    assert.match(finding.reason!, kind === "capped evidence" ? /static effort cap/ : /Remove credential-shaped text.*Sprite token/);
    assert.equal(finding.evidence, undefined);
    assert.ok(manager.contextFeedback!.includes(finding.reason!));
    assert.equal(run.blockCode, undefined);
    assert.equal(run.decisions.length, 0);
    clean(run.events);
  });
}

test("restoring a team leaves previously sealed read reports unchanged", async t => {
  const h = openPool();
  t.after(h.close);
  h.report(h.stored.run.members[0]!, smallRead);
  const scout = await h.nextReader();
  assert.ok(scout);
  const saved = h.f.readRecord<Stored>("team", h.f.run.id);
  saved.run.members[0]!.report = rejectedRead;
  const legacy: TeamReport = { ...findings, summary: sprite };
  Object.assign(saved.run.members.at(-1)!, { status: "reported", report: legacy });
  h.f.writeRecord("team", h.f.run.id, saved);
  await h.restart();
  assert.deepEqual(h.stored.run.members.map(member => member.report), [rejectedRead, legacy]);
});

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
    const flagged = memberEntryPostSchema.parse({ kind: "finding", summary: "Flagged", body: { items: [{ ...evidence, observation: sprite }] } });
    f.post(reader.sessionId, "team-entry", { op: "post", runId: f.run.id, memberId: reader.memberId, revision: reader.revision,
      requestId: memberEntryId(reader, flagged), entry: flagged });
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

test("a damaged read record blocks only its own team after a restart, and a resume plans again within the limits", async () => {
  const { f, teams, stored, report, nextReader, close } = openPool();
  try {
    report(stored.run.members[0]!, smallRead);
    await nextReader();
    await teams.close(); await teams.idle();
    const saved = f.readRecord<Stored>("team", f.run.id);
    const goal = saved.run.goal!, reads = structuredClone(saved.run.reads);
    delete saved.run.goal;
    saved.run.reads!.requests[0]!.phases[0]!.status = "settled";
    const damaged = structuredClone(saved.run.reads);
    f.writeRecord("team", f.run.id, saved);
    const finished = randomUUID(), planned = randomUUID(), delivering = randomUUID(), healthy = randomUUID();
    f.writeRecord("team", finished, { ...saved, run: { ...saved.run, id: finished, members: [], status: "ready-for-review" } });
    f.writeRecord("team", healthy, { ...saved, run: { ...saved.run, id: healthy, reads } });
    f.writeRecord("team", planned, { ...saved, run: { ...saved.run, id: planned, status: "needs-input",
      tasks: [{ id: "edit", title: "Edit", instructions: "Edit.", acceptance: ["Done"], dependsOn: [], paths: ["src"], status: "integrated" }] } });
    f.writeRecord("team", delivering, { ...saved, run: { ...saved.run, id: delivering, revision: 2, status: "planning" } });
    const open = () => {
      const service = f.openTeam();
      return { service,
        record: (id: string) => (service as unknown as { record(id: string): Stored }).record(id),
        step: (item: Stored) => (service as unknown as { step(stored: Stored): Promise<void> }).step(item) };
    };
    const first = open();
    const restored = first.record(f.run.id);
    assert.deepEqual([restored.run.reads, restored.damagedReads?.value], [undefined, damaged]);
    assert.equal(first.service.readPool.grantFor(restored, restored.run.members[0]!.memberId).allowanceLeft, 39);
    assert.equal(memberLimit({ ...restored.run, goal }), goal.maxMembers + 1);
    assert.equal(first.record(finished).run.status, "ready-for-review");
    assert.deepEqual([first.record(healthy).run.reads, first.record(healthy).damagedReads], [reads, undefined]);
    await first.step(restored);
    assert.equal(restored.run.status, "blocked");
    assert.match(restored.run.reason ?? "", /read requests is damaged/);
    await waitFor(async () => { await first.step(restored); return !restored.halt; }, Boolean);
    for (const id of [healthy, planned, delivering]) {
      await first.step(first.record(id));
      assert.equal(first.record(id).damagedReads?.planRevision, undefined);
      assert.notEqual(first.record(id).run.blockCode, "damaged-read-state");
    }
    await first.service.close(); await first.service.idle();
    const second = open();
    const again = second.record(f.run.id);
    assert.deepEqual([again.run.status, again.damagedReads?.value], ["blocked", damaged]);
    assert.equal(second.service.statuses().find(item => item.id === f.run.id)?.resumable, true);
    const launches = f.launches.length;
    await second.service.resume(f.run.id, { requestId: randomUUID(), revision: 1 });
    await waitFor(async () => { await second.step(again); return f.launches.length > launches; }, Boolean, 30000);
    assert.deepEqual([again.run.revision, again.run.status, again.run.members.at(-1)?.role], [2, "planning", "project-manager"]);
    await second.service.close(); await second.service.idle();
  } finally { await close(); }
});

for (const stop of ["pending", "refused"] as const) {
  test(`a capped reader with a ${stop} stop allows sibling reports and dispatch`, async () => {
    let now = Date.now();
    const { f, stored, report, tick, close } = openPool([], { now: () => now });
    try {
      report(stored.run.members[0]!, readModules(["one", "two", "three"], 2));
      const readers = await waitFor(async () => {
        await tick();
        return stored.run.members.filter(member => member.role === "scout" && member.status === "running");
      }, members => members.length === 2);
      const capped = readers[0]!, sibling = readers[1]!;
      capped.startedAt = new Date(now - 11 * 60000).toISOString();
      let held = true, attempts = 0;
      const stopSession = f.manager.stopTeamSession;
      f.manager.stopTeamSession = async sessionId => {
        if (sessionId === capped.sessionId && held) {
          attempts++;
          if (stop === "refused") throw new TeamStopRefused("The owner controls this session.");
          return f.manager.state(sessionId);
        }
        return stopSession(sessionId);
      };
      report(sibling, findings);
      const steps = () => stored.run.reads!.requests[0]!.phases[0]!.steps;
      await tick();
      assert.equal(steps()[1]!.status, "complete");
      if (stop === "refused") {
        assert.equal(capped.status, "unavailable");
        assert.equal(stored.run.reason, STOP_REFUSED_REASON);
      }
      const third = await waitFor(async () => {
        await tick();
        return stored.run.members.find(member => member.memberId === steps()[2]!.memberIds[0] && member.status === "running");
      }, Boolean);
      assert.ok(third);
      assert.equal(steps()[0]!.status, "running");
      if (stop === "refused") assert.equal(attempts, 1);
      else assert.ok(attempts > 0);
      held = false;
      now += STOP_REFUSAL_BACKOFF_MS;
      await tick();
      assert.equal((await f.manager.state(capped.sessionId)).status, "exited");
      assert.equal(steps()[0]!.status, "failed");
      assert.notEqual(stored.run.reason, STOP_REFUSED_REASON);
      report(third, findings);
      await tick();
      assert.equal(steps()[2]!.status, "complete");
    } finally { await close(); }
  });
}

for (const retry of ["stall", "provider limit"] as const) {
  test(`a dirty read scout fails only its step during a ${retry} retry`, async () => {
    const { f, stored, report, nextReader, tick, close } = openPool();
    try {
      const request = readModules(["one", "two"], 1);
      if (retry === "provider limit") {
        stored.run.lineup = structuredClone(limitLineup);
        request.phases[0]!.steps[0]!.agentProfileId = "haiku";
        request.phases[0]!.steps[1]!.agentProfileId = "codex-light";
      }
      report(stored.run.members[0]!, request);
      const dirty = await nextReader();
      assert.ok(dirty);
      writeFileSync(join(dirty.cwd, "unexpected.txt"), "A scout edit");
      if (retry === "stall") f.config.teams!.stallMinutes = 5;
      else f.post(dirty.sessionId, "signal", { kind: "provider-limit", limit: "usage", confidence: "corroborated", provider: "claude", source: "hook", message: "Usage exhausted" });
      await tick();
      const failed = stored.run.reads!.requests[0]!.phases[0]!.steps[0]!;
      assert.equal(failed.status, "failed");
      const finding = Object.values(stored.readFindings ?? {}).find(item => item.stepId === failed.id);
      assert.match(finding?.reason ?? "", /read-only/i);
      assert.deepEqual(failed.memberIds, [dirty.memberId]);
      assert.equal(dirty.status, "stopped");
      f.config.teams!.stallMinutes = 60;
      const sibling = await nextReader();
      assert.ok(sibling);
      assert.notEqual(sibling.taskId, dirty.taskId);
      report(sibling, findings);
      await tick();
      const settled = stored.run.reads!.requests[0]!;
      assert.equal(settled.status, "ended");
      assert.equal(settled.phases[0]!.steps[1]!.status, "complete");
      assert.deepEqual(stored.run.members.filter(member => member.taskId === dirty.taskId).map(member => member.memberId), [dirty.memberId]);
    } finally { await close(); }
  });
}
