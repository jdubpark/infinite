import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createRemoteClient, type RemoteClient } from "@infinite/remote";
import { waitFor } from "./helpers.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { changeIndex, checkTimeoutReason } from "../packages/host/src/teams.js";
import { type TeamLineup, type TeamRun, type TeamView } from "../packages/host/src/team-types.js";
import { LEGACY_READ_ONLY_ROLE_CHANGED_FILES_REASON } from "../packages/host/src/team-workspace.js";
import { git, limitLineup as fallbackLineup, mixedLineup, fixture } from "./team-fixture.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";

const checkpoints = (run: Pick<TeamRun, "events">) => run.events.map(event => event.text).filter(text => text.startsWith("Project checkpoint"));

test("a team builds concurrently in isolated copies, stores ordered events, and produces checked, reviewed work without changing its source", { timeout: 120000 }, async () => {
  const f = await fixture();
  const owner = createRemoteClient({ url: f.host.origin, token: f.host.tokens.owner });
  const viewer = createRemoteClient({ url: f.host.origin, token: f.host.tokens.viewer });
  let store: EvidenceStore | undefined, apiStopped = false;
  try {
    const request = f.create();
    for (const role of ["controller", "viewer"] as const)
      assert.equal((await f.host.fetchApi("/teams", role, request)).status, 403);
    const created = await owner.request<TeamView>("/teams", { body: request });
    const id = created.id;
    assert.equal(id, request.requestId);
    const retry = await f.host.fetchApi("/teams", "owner", request);
    assert.equal(retry.body.id, id);
    assert.equal((await f.host.fetchApi("/teams", "owner", { ...request, useConfiguredLineup: false })).body.id, id, "Explicit single-provider selection must retain legacy request identity");
    assert.equal((await f.host.fetchApi("/teams", "owner", { ...request, objective: "A different task" })).status, 409);
    for (const action of ["pause", "resume", "cancel"])
      assert.equal((await f.host.fetchApi(`/teams/${id}/${action}`, "controller", { requestId: randomUUID(), revision: 1 })).status, 403);
    assert.equal((await f.host.fetchApi(`/teams/${id}/steer`, "viewer", { requestId: randomUUID(), revision: 1, text: "Unauthorized steering" })).status, 403);
    assert.equal((await viewer.request<TeamView>(`/teams/${id}`)).id, id);
    const finished = await f.settled(id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.equal(finished.review?.verdict, "approved");
    assert.ok(finished.checks.length > 0 && finished.checks.every(check => check.status === "passed"));
    assert.deepEqual(finished.tasks.map(task => task.status), ["integrated", "integrated"]);
    const starts = finished.events.filter(event => event.text.includes("project-defined checks"));
    assert.equal(starts.length, 1, "the creation retry keeps one policy record");
    assert.match(starts[0]!.text, /human review/);
    const history = checkpoints(finished);
    assert.equal(history.length, 1, "the coordinator, two implementers and reviewer share one checkpoint");
    assert.ok(history[0]!.includes(`verified commit ${finished.headCommit!.slice(0, 12)}`));
    assert.match(history[0]!, /integrated 2 of 2 tasks.*2 files.*24 h/);
    assert.doesNotMatch(history[0]!, /a\.txt|b\.txt|check\.mjs/);
    assert.equal(readFileSync(join(finished.workspace, "a.txt"), "utf8"), "revision 1\n");
    assert.equal(readFileSync(join(finished.workspace, "b.txt"), "utf8"), "revision 1\n");
    assert.equal(git(f.source, "rev-parse", "HEAD"), f.base);
    assert.equal(git(f.source, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(f.source, "original.txt"), "utf8"), "The configured project remains unchanged.\n");
    const workers = readdirSync(f.receipts).filter(name => name.endsWith(".json"))
      .map(name => JSON.parse(readFileSync(join(f.receipts, name), "utf8")))
      .filter(value => value.role === "implementer");
    assert.equal(workers.length, 2, "A retried creation must not launch duplicate implementers");
    assert.equal(new Set(workers.map(worker => worker.cwd)).size, 2);
    assert.ok(workers.every(worker => worker.cwd !== f.source && worker.finishedAt));
    assert.ok(Math.max(...workers.map(worker => worker.startedAt)) < Math.min(...workers.map(worker => worker.finishedAt)), "The implementers must actually overlap");
    assert.equal((await viewer.request<{ teams: TeamView[] }>("/teams")).teams.filter(run => run.id === id).length, 1);
    const record = await f.host.fetchApi(`/teams/${id}/record`, "viewer");
    assert.equal(record.status, 200, JSON.stringify(record.body));
    assert.equal(record.body.owner.kind, "run");
    assert.equal(record.body.record.criteria[0].statementOf, "objective");
    assert.equal(record.body.record.statement.objective, request.objective);
    assert.equal(record.body.log[0].op, "record.created"); assert.equal(record.body.log[0].actor, "host");
    const missing = await f.host.fetchApi(`/teams/${randomUUID()}/record`, "viewer");
    assert.equal(missing.status, 404); assert.equal(missing.body.code, "team-not-found");
    const commands = readFileSync(join(f.receipts, "commands.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(commands.some(command => command.cwd === f.source && command.command === "git"), "Source Git inspection must use the configured execution identity");
    for (const worker of workers)
      assert.ok(commands.some(command => command.cwd === worker.cwd && command.command === "git" && command.args.includes("add")), "Git must not stage agent-controlled files as the API identity");
    const checkCommands = commands.filter(command => [process.execPath, "sh"].includes(command.command) && command.args.includes("check.mjs"));
    assert.ok(checkCommands.length > 0, "Configured checks must use the execution identity");
    for (const command of checkCommands) {
      assert.ok(command.cwd.startsWith(join(dirname(finished.workspace), "verification") + "/"), "Configured checks must run in a separate verification copy");
      assert.equal(git(command.cwd, "rev-parse", "HEAD"), finished.headCommit, "The checked commit must match the reviewed integration commit");
    }

    owner.close();
    viewer.close();
    await f.host.stopApi();
    apiStopped = true;
    store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.host.config.stateDir), vaultKey: readFileSync(f.host.config.keyFile) });
    const events: { seq: number; kind: string; memberId?: string; data: Record<string, unknown> }[] = [];
    for (let after = 0; ;) {
      const page = store.events({ runId: finished.id, after, limit: 500 });
      events.push(...page.events);
      if (!page.more) break;
      after = page.cursor;
    }
    const kinds = (kind: string) => events.filter(event => event.kind === kind);
    for (const kind of ["run.created", "run.prepared", "plan.accepted", "check.finished", "review.recorded", "run.settled"])
      assert.equal(kinds(kind).length, 1, kind);
    assert.equal(kinds("task.planned").length, 2);
    assert.equal(kinds("task.integrated").length, 2);
    for (const kind of ["member.stopped", "repair.started", "ledger.gap"]) assert.equal(kinds(kind).length, 0, kind);
    assert.equal(kinds("check.finished")[0]!.data.passed, true);
    assert.equal(kinds("review.recorded")[0]!.data.verdict, "approved");
    assert.equal(kinds("run.settled")[0]!.data.status, "ready-for-review");
    for (const member of finished.members) {
      const started = events.filter(event => event.kind === "member.started" && event.memberId === member.memberId);
      const reported = events.filter(event => event.kind === "member.reported" && event.memberId === member.memberId);
      assert.equal(started.length, 1, `one member.started for ${member.role}`);
      assert.equal(reported.length, 1, `one member.reported for ${member.role}`);
      assert.ok(started[0]!.seq < reported[0]!.seq, `${member.role} starts before it reports`);
    }
    const stages = [["run.created"], ["run.prepared"], ["plan.accepted"], ["task.planned"], ["task.integrated"], ["check.finished"], ["review.recorded"], ["run.settled"]];
    const seqs = stages.map(([kind]) => kinds(kind!).map(event => event.seq));
    for (let i = 1; i < seqs.length; i++)
      assert.ok(Math.max(...seqs[i - 1]!) < Math.min(...seqs[i]!), `${stages[i - 1]![0]} precedes ${stages[i]![0]}`);
  } finally { store?.close(); owner.close(); viewer.close(); if (apiStopped) await f.host.start(); await f.close(); }
});

test("changeIndex parses name-status and numstat -z records with statuses, counts, and binary nulls", () => {
  const nameStatus = ["A", "a.txt", "M", "src/b.ts", "D", "gone.md", "R100", "old/c.ts", "new/c.ts", "", ""].join("\0");
  const numstat = ["1\t0\ta.txt", "3\t2\tsrc/b.ts", "0\t4\tgone.md", "2\t1\t", "old/c.ts", "new/c.ts", "-\t-\tlogo.png", ""].join("\0");
  const index = changeIndex(nameStatus, numstat, "a".repeat(40), "2026-10-25T00:00:00.000Z");
  assert.deepEqual(index, {
    headCommit: "a".repeat(40), recordedAt: "2026-10-25T00:00:00.000Z", truncated: false,
    files: [
      { path: "a.txt", status: "added", added: 1, removed: 0 },
      { path: "src/b.ts", status: "modified", added: 3, removed: 2 },
      { path: "gone.md", status: "removed", added: 0, removed: 4 },
      { path: "new/c.ts", status: "renamed", added: 2, removed: 1 },
    ],
  });
  assert.equal(changeIndex(undefined, numstat, "a".repeat(40), "2026-10-25T00:00:00.000Z"), undefined);
  const binary = changeIndex("M\0logo.png\0", "-\t-\tlogo.png\0", "b".repeat(40), "2026-10-25T00:00:00.000Z");
  assert.deepEqual(binary?.files, [{ path: "logo.png", status: "modified", added: null, removed: null }]);
  const unknown = changeIndex("A\0new.txt\0", undefined, "b".repeat(40), "2026-10-25T00:00:00.000Z");
  assert.deepEqual(unknown?.files, [{ path: "new.txt", status: "added", added: null, removed: null }]);
  const many = changeIndex(Array.from({ length: 401 }, (_, n) => `A\0f${n}.txt\0`).join(""), undefined, "b".repeat(40), "2026-10-25T00:00:00.000Z");
  assert.equal(many?.files.length, 400);
  assert.equal(many?.truncated, true);
});

test("review rubrics drop self-grading, integration records docs/tests, and owner ratings are idempotent", { timeout: 120000 }, async () => {
  const { limitFallback: _limitFallback, ...implementerProfile } = fallbackLineup.implementers[0];
  const reviewerProfile = { ...implementerProfile, id: "rubric-reviewer", label: "Rubric reviewer", model: "Claude-Haiku-5.5", tier: "strong" as const };
  const lineup: TeamLineup = { ...fallbackLineup, reviewer: reviewerProfile };
  const f = await fixture("rubric", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    const finished = await f.settled(created.body.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    const taskA = finished.tasks.find(task => task.id === "a")!;
    const taskB = finished.tasks.find(task => task.id === "b")!;
    assert.equal(taskA.rubric, undefined);
    assert.equal(taskB.rubric?.version, 1);
    assert.equal(taskB.rubric?.reviewerProfileId, reviewerProfile.id);
    assert.equal(taskA.diffStat?.docs, true);
    assert.equal(taskA.diffStat?.tests, true);
    assert.deepEqual(finished.changes?.files.map(file => `${file.path}:${file.status}`).sort(), ["a.txt:added", "b.txt:added", "docs/x.md:added", "tests/y.test.ts:added"]);
    assert.equal(finished.changes?.headCommit, finished.headCommit);
    assert.equal(finished.changes?.truncated, false);
    assert.ok(taskA.changedPaths && taskA.changedPaths.paths.length > 0, JSON.stringify(taskA.changedPaths));
    assert.equal(taskA.changedPaths?.truncated, false);
    assert.ok(finished.events.some(event => /rubric for task a was dropped/.test(event.text)));

    const path = `/teams/${finished.id}/tasks/a/rating`, requestId = randomUUID();
    const input = { requestId, score: 4, note: "Useful result" };
    assert.equal((await f.host.fetchApi(path, "viewer", input)).status, 403);
    const first = await f.host.fetchApi(path, "owner", input);
    assert.equal(first.status, 200);
    const at = first.body.ownerRating.at;
    const retry = await f.host.fetchApi(path, "owner", input);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.ownerRating.at, at);
    assert.equal((await f.host.fetchApi(path, "owner", { ...input, score: 5 })).status, 409);
  } finally { await f.close(); }
});

test("legacy create capacity is ignored and ready work uses the PM-selected limit", { timeout: 120000 }, async () => {
  const f = await fixture("scale-up", undefined, {}, { parallelism: 2 });
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const finished = await f.settled(created.body.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.equal(finished.workers.limit, 4, "Omitted PM capacity defaults to the host ceiling despite the legacy create value of two");
    assert.deepEqual(finished.tasks.map(task => task.status), ["integrated", "integrated", "integrated"]);
    const workers = readdirSync(f.receipts).filter(name => name.endsWith(".json"))
      .map(name => JSON.parse(readFileSync(join(f.receipts, name), "utf8")))
      .filter(value => value.runId === finished.id && value.role === "implementer");
    assert.deepEqual(workers.map(worker => worker.taskId).sort(), ["a", "b", "c"]);
    assert.ok(workers.find(worker => worker.taskId === "c")!.startedAt < workers.find(worker => worker.taskId === "a")!.finishedAt,
      "Task c must start while task a is still running");
    const moments = workers.flatMap(worker => [[worker.startedAt, 1], [worker.finishedAt, -1] as [number, number]] as [number, number][]).sort((a, b) => a[0] - b[0]);
    let running = 0, maximum = 0;
    for (const [, delta] of moments) { running += delta; maximum = Math.max(maximum, running); }
    assert.ok(maximum <= 4, `Observed ${maximum} overlapping implementers`);
    assert.ok(maximum >= 2, "Independent ready work uses the capacity selected by the PM");
  } finally { await f.close(); }
});

test("a full run projects its outcomes", { timeout: 120000 }, async () => {
  const f = await fixture();
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const run = await f.settled(created.body.id);
    assert.equal(run.status, "ready-for-review", JSON.stringify(run));
    const view = await waitFor(() => f.host.fetchApi(`/outcomes/runs/${run.id}`, "owner"), response => response.status === 200 && response.body.rows.length === 2, 30000);
    assert.equal(view.body.summary.status, "ready-for-review", JSON.stringify(view.body));
    for (const served of [view.body.summary, ...view.body.rows, ...view.body.members])
      for (const name of ["projectRef", "taskRef", "areaRef"]) assert.equal(Object.hasOwn(served, name), false, name);
    assert.equal(view.body.rows[0].payload.projectId, run.projectId);
    for (const row of view.body.rows)
      assert.deepEqual([row.integrated, row.accepted, row.firstPass, row.held, row.disposition], [1, 1, 1, null, "integrated"], JSON.stringify(row));
    const roles = view.body.members.map((member: { role: string }) => member.role);
    assert.ok(roles.includes("project-manager"), JSON.stringify(roles));
    assert.ok(roles.includes("reviewer"), JSON.stringify(roles));
    assert.equal((await f.host.fetchApi(`/outcomes/runs/${run.id}`, "viewer")).status, 200);
    assert.equal((await f.host.fetchApi(`/outcomes/runs/${randomUUID()}`, "owner")).status, 404);
  } finally { await f.close(); }
});

test("an owner cannot change agent-managed capacity and the refusal does not mutate the limit", { timeout: 120000 }, async () => {
  const f = await fixture("live-limit", undefined, {}, { parallelism: 1 });
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    await waitFor(() => existsSync(join(f.receipts, `${created.body.id}.a-started`)), Boolean, 30000);
    const before = await f.get(created.body.id);
    assert.deepEqual(before.workers, { limit: 1, max: 4, running: 1, ready: 1 });
    const request = { requestId: randomUUID(), revision: before.revision, parallelism: 2 };
    const changed = await f.host.fetchApi(`/teams/${before.id}/parallelism`, "owner", request);
    assert.deepEqual([changed.status, changed.body.code], [409, "agent-managed-capacity"]);
    const unchanged = await f.get(before.id);
    assert.deepEqual([unchanged.revision, unchanged.workers.limit], [before.revision, 1]);
    for (const role of ["controller", "viewer"] as const)
      assert.equal((await f.host.fetchApi(`/teams/${before.id}/parallelism`, role, { requestId: randomUUID(), revision: before.revision, parallelism: 1 })).status, 403);
    writeFileSync(join(f.receipts, `${before.id}.release`), "release", { mode: 0o600 });
    const finished = await f.settled(before.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.equal(finished.workers.limit, 1);
    assert.equal(finished.revision, before.revision);
    const closed = await f.host.fetchApi(`/teams/${before.id}/parallelism`, "owner", { requestId: randomUUID(), revision: finished.revision, parallelism: 1 });
    assert.deepEqual([closed.status, closed.body.code], [409, "agent-managed-capacity"]);
  } finally { await f.close(); }
});

test("mixed teams pin real worker launches across configuration changes, restart, and a question retry", { timeout: 120000 }, async () => {
  const f = await fixture("mixed", mixedLineup, {}, { trustWorkspaces: true });
  try {
    const request = f.create();
    const created = await f.host.fetchApi("/teams", "owner", request);
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const permission = await waitFor(() => f.get(created.body.id), run => run.reason?.startsWith("A provider needs user input.") === true, 30000);
    const coordinator = permission.members.find(member => member.role === "project-manager")!;
    const session = await f.host.fetchApi(`/sessions/${coordinator.sessionId}`);
    assert.equal(session.status, 200);
    assert.equal(session.body.attention.state, "needs-you");
    assert.equal(session.body.attention.prompt.kind, "permission");
    assert.equal(session.body.attention.prompt.source, "hook");
    writeFileSync(join(f.receipts, `${coordinator.memberId}.permission-release`), "continue", { mode: 0o600 });
    const waiting = await waitFor(() => f.get(created.body.id), run => run.status === "needs-input"
      && run.decisions.length === 1 && run.recovery?.status === "planning", 45000);
    const reportedCoordinator = waiting.members.find(member => member.memberId === coordinator.memberId)!;
    assert.equal(reportedCoordinator.status, "stopped");
    assert.equal(reportedCoordinator.report?.kind, "plan");
    assert.equal(waiting.reason, undefined, "A stopped provider's permission notice must not remain while another member awaits a product decision");
    const decision = waiting.decisions[0];
    const original = waiting.members.find(member => member.memberId === decision.memberId)!;
    assert.equal(original.role, "project-manager", "The owner question is routed through the PM after worker diagnosis");
    assert.equal(decision.recommendation, undefined, "A question from a member started before recommendations were required still becomes a decision");
    assert.equal(waiting.recovery?.source.code, "agent-question");
    assert.equal(waiting.recovery?.source.reportKind, "question");
    assert.match(waiting.recovery?.source.reason ?? "", /owner decision: .* The asking agent recommends: Compact\. Reason: The first file already uses it\.$/, "The PM's recovery reads the worker's recommendation");
    const sourceMember = waiting.members.find(member => member.memberId === waiting.recovery?.source.memberId)!;
    assert.equal(sourceMember.taskId, "b");
    assert.deepEqual(sourceMember.modelProfile, mixedLineup.implementers[1]);
    assert.ok(waiting.continuations?.[0]?.tasks.some(task => task.id === "a" && task.status === "integrated"), "Integrated sibling work remains in revision history");
    const changed = structuredClone(mixedLineup);
    const replacement = (profile: TeamLineup["coordinator"]): TeamLineup["coordinator"] => ({ id: profile.id, label: profile.label,
      provider: "codex", model: "gpt-6-sol", effort: "medium" });
    changed.coordinator = replacement(changed.coordinator);
    changed.integrator = replacement(changed.integrator);
    changed.reviewer = replacement(changed.reviewer);
    changed.implementers = changed.implementers.map(replacement);
    await f.host.stopApi();
    f.host.config.teams!.lineup = changed;
    writeFileSync(join(f.host.root, "config.json"), JSON.stringify(f.host.config));
    await f.host.start();
    const recovered = await f.get(waiting.id);
    assert.deepEqual(recovered.lineup, mixedLineup);
    assert.equal(recovered.members.length, waiting.members.length);
    const retriedCreation = await f.host.fetchApi("/teams", "owner", request);
    assert.equal(retriedCreation.status, 200, JSON.stringify(retriedCreation.body));
    assert.deepEqual(retriedCreation.body.lineup, mixedLineup, "The new host coordinator must not change an existing request's lineup");
    const answerPath = `/teams/${waiting.id}/decisions/${decision.id}/answer`;
    const answer = { requestId: randomUUID(), revision: waiting.revision, text: "Compact" };
    assert.equal((await f.host.fetchApi(answerPath, "controller", answer)).status, 200);
    assert.equal((await f.host.fetchApi(answerPath, "controller", answer)).status, 200);
    assert.equal((await f.get(waiting.id)).decisions.find(item => item.id === decision.id)?.answeredBy, "owner");
    const finished = await f.settled(waiting.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.deepEqual(finished.lineup, mixedLineup);
    const attempts = finished.members.filter(member => member.taskId === "b");
    assert.equal(attempts.length, 2, "An answer retry must create exactly one replacement worker");
    assert.notEqual(attempts[0].cwd, attempts[1].cwd, "A recovered revision gets a fresh worker workspace");
    assert.equal(finished.members.filter(member => member.role === "integrator").length, 1);
    assert.equal(finished.review?.verdict, "approved");
    assert.ok(finished.checks.some(check => check.status === "failed" && check.exitCode === 18));
    assert.ok(finished.checks.some(check => check.status === "passed"));

    for (const member of finished.members) {
      const expected = member.role === "project-manager" ? mixedLineup.coordinator
        : member.role === "reviewer" ? mixedLineup.reviewer
        : member.role === "integrator" ? mixedLineup.integrator
        : mixedLineup.implementers[member.taskId === "a" ? 0 : 1];
      assert.deepEqual(member.modelProfile, expected);
      assert.equal(member.provider, expected.provider);
      const worker = JSON.parse(readFileSync(join(f.receipts, `${member.memberId}.json`), "utf8"));
      assert.equal(worker.provider, expected.provider, "The selected provider profile must reach the actual child process");
      const args: string[] = worker.argv;
      assert.equal(args.filter(arg => arg === "--model").length, 1);
      assert.equal(args[args.indexOf("--model") + 1], expected.model);
      if (expected.provider === "claude") {
        assert.equal(args[args.indexOf("--effort") + 1], expected.effort);
        assert.ok(args.includes("--mcp-config"));
        assert.equal(args[args.indexOf("mcp__infinite_team__report") - 1], "--allowedTools", member.role);
      } else if (expected.provider === "codex") {
        const effortIndex = args.indexOf(`model_reasoning_effort="${expected.effort}"`);
        assert.ok(effortIndex > 0);
        assert.equal(args[effortIndex - 1], "-c");
        assert.ok(!args.includes("--effort") && !args.includes("--mcp-config"));
        const settings = new Map<string, unknown>();
        for (let index = 0; index < args.length - 1; index++) {
          if (args[index] === "-c" && args[index + 1].startsWith("mcp_servers.infinite_team.")) {
            const override = args[++index].slice("mcp_servers.infinite_team.".length), equals = override.indexOf("=");
            settings.set(override.slice(0, equals), JSON.parse(override.slice(equals + 1)));
          }
        }
        assert.equal(settings.get("command"), process.execPath);
        assert.deepEqual(settings.get("env_vars"), ["INFINITE_HOOK_URL", "INFINITE_HOOK_TOKEN", "INFINITE_TEAM_ASSIGNMENT", "INFINITE_PROJECT_ID"]);
        assert.equal(settings.get("tools.report.approval_mode"), "approve");
        assert.match(worker.prompt ?? "", /report tool of the infinite_team MCP server/);
      } else {
        assert.equal(worker.model, expected.model);
        assert.equal(worker.variant, expected.variant);
        assert.match(worker.prompt, /You are the team's implementer/);
        assert.ok(!args.includes("--prompt") && !args.includes("--effort") && !args.includes("--auto"));
      }
      const session = await f.host.fetchApi(`/sessions/${member.sessionId}`);
      assert.equal(session.status, 200);
      assert.equal(session.body.provider, expected.provider);
      assert.equal(session.body.workspaceTrusted, true);
      assert.equal(worker.trustedWorkspace, worker.cwd);
      const override = args.indexOf(`projects={${JSON.stringify(worker.cwd)}={trust_level="trusted"}}`);
      assert.equal(override > 0 && args[override - 1] === "-c", expected.provider === "codex");
    }
    const claudeConfig = JSON.parse(readFileSync(join(f.home, ".claude.json"), "utf8"));
    const claudeFolders = finished.members.filter(member => member.provider === "claude").map(member =>
      JSON.parse(readFileSync(join(f.receipts, `${member.memberId}.json`), "utf8")).cwd);
    assert.ok(claudeFolders.length >= 2);
    assert.deepEqual(Object.keys(claudeConfig.projects).sort(), [...new Set(claudeFolders)].sort());
    for (const folder of claudeFolders) assert.equal(claudeConfig.projects[folder].hasTrustDialogAccepted, true);
    assert.equal(git(f.source, "rev-parse", "HEAD"), f.base);
    assert.equal(git(f.source, "status", "--porcelain"), "");
  } finally { await f.close(); }
});

test("mixed plans reject absent, unknown, and fixed-role model selections before launching any implementer", { timeout: 120000 }, async () => {
  const f = await fixture("mixed-invalid", mixedLineup);
  try {
    const forged = await f.host.fetchApi("/sessions", "owner", {
      requestId: randomUUID(), projectId: "rehearsal", provider: "claude", title: "Untrusted model override", prompt: "Do not launch",
      teamModelProfile: mixedLineup.coordinator,
    });
    assert.equal(forged.status, 400, "Public session requests cannot supply the scheduler's internal model selection");
    const mismatch = await f.host.fetchApi("/teams", "owner", { ...f.create(), provider: "codex" });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.code, "team-provider-mismatch");
    assert.equal((await f.host.fetchApi("/teams")).body.teams.length, 0);
    for (const selection of [{}, { agentProfileId: "unknown-profile" }, { agentProfileId: "opus-coordinator" }]) {
      writeFileSync(join(f.receipts, "invalid-profile.json"), JSON.stringify(selection));
      const created = await f.host.fetchApi("/teams", "owner", f.create());
      assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
      const blocked = await f.settled(created.body.id);
      assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
      assert.match(blocked.reason ?? "", /agentProfileId.*implementer pool/);
      assert.equal(blocked.members.length, 1, "The valid first task must not launch before the rest of the plan is validated");
      assert.equal(blocked.members[0].role, "project-manager");
      assert.equal(blocked.tasks.length, 0);
      assert.equal(blocked.checks.length, 0);
      assert.equal((await f.host.fetchApi(`/teams/${blocked.id}/cancel`, "owner", { requestId: randomUUID(), revision: blocked.revision })).status, 200);
    }
  } finally { await f.close(); }
});

test("a selected team decision mode is persisted by the service across API restart", { timeout: 60000 }, async () => {
  const f = await fixture("mcp");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const running = await waitFor(() => f.get(created.body.id), run => run.members.some(member => member.status === "running") && existsSync(join(f.receipts, "mcp-capability.json")), 30000);
    const capability = JSON.parse(readFileSync(join(f.receipts, "mcp-capability.json"), "utf8"));
    const report = { requestId: randomUUID(), runId: capability.assignment.runId, memberId: capability.assignment.memberId, revision: capability.assignment.revision,
      report: { kind: "question", question: "May this operation proceed?", options: ["Approve once", "Deny"], answerMode: "approval" } };
    const submitted = await fetch(`${capability.url}/team-report`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${capability.token}` }, body: JSON.stringify(report) });
    assert.equal(submitted.status, 204);
    const waiting = await waitFor(() => f.get(running.id), run => run.decisions.length === 1 && run.status === "needs-input", 30000);
    assert.equal(waiting.decisions[0].answerMode, "approval");

    await f.host.stopApi(); await f.host.start();
    const recovered = await f.get(waiting.id);
    assert.equal(recovered.decisions[0].answerMode, "approval", "The selected mode is part of the durable decision record");
  } finally { await f.close(); }
});

test("questions and steering survive API restart with durable retries and stale revision refusals", { timeout: 120000 }, async () => {
  const f = await fixture("question");
  let controller: RemoteClient | undefined;
  try {
    const request = f.create();
    const created = await f.host.fetchApi("/teams", "owner", request);
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const waiting = await waitFor(() => f.get(created.body.id), run => run.decisions.length === 1 && run.status === "needs-input", 30000);
    const decision = waiting.decisions[0];
    assert.equal(decision.answerMode, undefined, "Legacy two-option questions remain ordinary choices after service persistence");
    assert.deepEqual(decision.recommendation, { answers: ["Compact"], reason: "Both files share one short label." }, "The decision carries the asking member's recommendation");
    await f.host.stopApi(); await f.host.start();
    const recovered = await f.get(waiting.id);
    assert.equal(recovered.decisions[0].id, decision.id);
    assert.equal(recovered.decisions[0].question, decision.question);
    assert.equal(recovered.decisions[0].answerMode, undefined, "Absent mode remains absent after restart");
    assert.equal(recovered.decisions[0].answer, undefined);
    assert.equal(recovered.members.length, waiting.members.length, "Restart must not duplicate the waiting child");
    const answer = { requestId: randomUUID(), revision: recovered.revision, text: "Compact" };
    const answerPath = `/teams/${waiting.id}/decisions/${decision.id}/answer`;
    assert.equal((await f.host.fetchApi(answerPath, "viewer", answer)).status, 403);
    controller = createRemoteClient({ url: f.host.origin, token: f.host.tokens.controller });
    const answered = await controller.request<TeamView>(answerPath, { body: answer });
    assert.equal(answered.decisions.find(item => item.id === decision.id)?.answer, "Compact");
    assert.deepEqual(answered.decisions.find(item => item.id === decision.id)?.recommendation, { ...decision.recommendation, outcome: "matched" }, "The recommendation survives the restart, and the answer records how it compared");
    assert.equal((await f.host.fetchApi(answerPath, "controller", answer)).status, 200);
    assert.equal((await f.host.fetchApi(answerPath, "controller", { ...answer, text: "Detailed" })).status, 409);
    const steer = { requestId: randomUUID(), revision: recovered.revision, text: "Use the revised requirements for both files." };
    const steered = await controller.request<TeamView>(`/teams/${waiting.id}/steer`, { body: steer });
    assert.equal(steered.revision, recovered.revision + 1);
    const repeated = await f.host.fetchApi(`/teams/${waiting.id}/steer`, "controller", steer);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.revision, steered.revision);
    assert.equal((await f.host.fetchApi(`/teams/${waiting.id}/steer`, "controller", { ...steer, requestId: randomUUID() })).status, 409);
    assert.ok([404, 409].includes((await f.host.fetchApi(answerPath, "controller", { ...answer, requestId: randomUUID() })).status));
    await waitFor(() => f.get(waiting.id), run => run.members.filter(member => member.revision === 2 && member.role === "implementer" && member.status === "running").length === 2, 30000);
    await f.host.stopApi(); await f.host.start();
    const durableRetry = await f.host.fetchApi(`/teams/${waiting.id}/steer`, "controller", steer);
    assert.equal(durableRetry.status, 200);
    assert.equal(durableRetry.body.revision, steered.revision);
    writeFileSync(join(f.receipts, `${waiting.id}.release`), "continue", { mode: 0o600 });
    const finished = await f.settled(waiting.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.equal(finished.revision, 2);
    assert.equal(readFileSync(join(finished.workspace, "a.txt"), "utf8"), "revision 2\n");
    assert.equal(readFileSync(join(finished.workspace, "b.txt"), "utf8"), "revision 2\n");
    assert.equal(finished.review?.revision, 2);
    assert.ok(finished.checks.length > 0 && finished.checks.every(check => check.revision === 2));
  } finally { controller?.close(); await f.close(); }
});

test("foreign reports and a successful process exit cannot substitute for an explicit bound report", { timeout: 60000 }, async () => {
  const f = await fixture("unreported");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const stopped = await f.settled(created.body.id);
    assert.equal(stopped.status, "blocked", JSON.stringify(stopped));
    assert.equal(stopped.tasks.length, 0);
    assert.equal(stopped.review, undefined);
    assert.ok(stopped.members.every(member => !member.report));
    assert.equal(git(f.source, "status", "--porcelain"), "");
  } finally { await f.close(); }
});

test("configured verification failures exhaust bounded repair rounds without becoming ready for review", { timeout: 120000 }, async () => {
  const f = await fixture("failed-check");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const blocked = await f.settled(created.body.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.ok(blocked.checks.length > 0);
    assert.ok(blocked.checks.every(check => check.status === "failed" && check.exitCode === 17));
    assert.ok(blocked.checks.some(check => check.output.includes("Configured verification failed")) && blocked.checks.every(check => !("scan" in check)), "the view carries check output, never prompt evidence");
    assert.equal(blocked.review, undefined);
    assert.ok(blocked.members.filter(member => member.role === "integrator").length <= 2, "Repairs must have a finite attempt budget");
    assert.equal(git(f.source, "rev-parse", "HEAD"), f.base);
  } finally { await f.close(); }
});

test("task ownership preserves filename bytes and refuses an out-of-scope file before integration", { timeout: 60000 }, async () => {
  const f = await fixture("scope-escape");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const blocked = await f.settled(created.body.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.match(blocked.reason ?? "", /outside its assigned paths/);
    assert.equal(blocked.recovery?.status, "exhausted", "Repeated scope violations exhaust bounded PM diagnosis");
    assert.match(checkpoints(blocked).at(-1)!, /outside its assigned paths.*2 of 2 recovery attempts/);
    assert.equal(blocked.recovery?.attempts, 2);
    assert.equal(existsSync(join(blocked.workspace, " a.txt")), false, "Rejected out-of-scope edits are never integrated");
    assert.equal(blocked.checks.length, 0, "The scope violation must be detected before verification can fail for a missing file");
    assert.notEqual(blocked.tasks.find(task => task.id === "a")?.status, "integrated");
    assert.equal(git(f.source, "status", "--porcelain"), "");
  } finally { await f.close(); }
});

test("review approval cannot make an integration checkout changed after verification ready", { timeout: 60000 }, async () => {
  const f = await fixture("changed-after-check");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const blocked = await f.settled(created.body.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.ok(blocked.checks.some(check => check.status === "passed"), "The checkout changes only after real verification passes");
    assert.equal(readFileSync(join(blocked.workspace, "a.txt"), "utf8"), "Changed after verification\n");
    assert.equal(git(f.source, "status", "--porcelain"), "");
  } finally { await f.close(); }
});

test("a configured check cannot change the canonical integration checkout and Resume replans from a clean head", { timeout: 120000 }, async () => {
  const f = await fixture("check-mutates");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const blocked = await f.settled(created.body.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.ok(blocked.checks.some(check => check.status === "passed"), "The configured check itself exits successfully");
    assert.match(checkpoints(blocked).at(-1)!, /Verification is unresolved/);
    assert.doesNotMatch(checkpoints(blocked).at(-1)!, /verified commit/);
    assert.equal(readFileSync(join(blocked.workspace, "a.txt"), "utf8"), "revision 1\n", "verification writes must stay in their disposable copy");
    assert.ok(blocked.events.some(event => /disposable verification workspace: .*\/verification\//.test(event.text)), "the retained verification copy must be discoverable");
    const setupRuns = readFileSync(join(f.receipts, "permission-setup.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(setupRuns.some(record => record.cwd.includes("/verification/")), "configured setup must run in the verification copy");
    const key = readFileSync(f.host.config.keyFile);
    const persisted = unseal<any>(key, `team:${blocked.id}`, readFileSync(join(f.host.config.stateDir, "teams", `${blocked.id}.sealed`), "utf8"));
    assert.equal(persisted.verificationRecovery?.failure, "verification-changed-files", "the structured recovery intent must be durable");

    const resumeAction = { requestId: randomUUID(), revision: blocked.revision };
    const resumed = await waitFor(() => f.host.fetchApi(`/teams/${blocked.id}/resume`, "owner", resumeAction), result => result.body?.code !== "members-stopping", 30000);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.status, "planning");
    assert.equal(resumed.body.revision, blocked.revision + 1);
    assert.equal(resumed.body.review, undefined);
    assert.equal(resumed.body.members.length, blocked.members.length, "Resume keeps prior member evidence");
    assert.notEqual(resumed.body.workspace, blocked.workspace);
    assert.equal(git(resumed.body.workspace, "rev-parse", "HEAD"), blocked.headCommit);
    assert.equal(git(resumed.body.workspace, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(blocked.workspace, "a.txt"), "utf8"), "revision 1\n", "recovery must leave the original integration copy intact");
    assert.ok(resumed.body.events.some(event => /Original integration copy preserved at .*; fresh workspace at .*recovery\//.test(event.text)), "recovery paths must remain discoverable");
    await waitFor(() => f.get(blocked.id), run => run.members.some(member => member.revision === resumed.body.revision), 30000);
    const replanning = unseal<any>(key, `team:${blocked.id}`, readFileSync(join(f.host.config.stateDir, "teams", `${blocked.id}.sealed`), "utf8"));
    assert.equal(replanning.verificationRecovery, undefined, "later saves must not restore the consumed recovery marker");
  } finally { await f.close(); }
});

test("a legacy completed read-only check failure resumes only from its current exact guard reason", { timeout: 120000 }, async () => {
  const f = await fixture("success");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const finished = await f.settled(created.body.id);
    await f.host.stopApi();
    const file = join(f.host.config.stateDir, "teams", `${finished.id}.sealed`);
    const key = readFileSync(f.host.config.keyFile);
    const stored = unseal<any>(key, `team:${finished.id}`, readFileSync(file, "utf8"));
    stored.run.status = "blocked";
    stored.run.reason = LEGACY_READ_ONLY_ROLE_CHANGED_FILES_REASON;
    stored.run.checks = stored.run.checks.map((check: TeamRun["checks"][number]) => ({ ...check, status: "failed", exitCode: 1, finishedAt: check.finishedAt ?? new Date().toISOString() }));
    stored.pending = { id: randomUUID(), kind: "check", revision: stored.run.revision };
    stored.checkHead = undefined;
    writeFileSync(join(finished.workspace, "a.txt"), "Auto-fixed in the preserved legacy workspace\n");
    writeSealed(file, key, `team:${finished.id}`, stored);

    await f.host.start();
    const blocked = await f.get(finished.id);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.reason, LEGACY_READ_ONLY_ROLE_CHANGED_FILES_REASON, "constructor recovery must preserve exact current provenance");
    assert.equal(blocked.resumable, true);
    const resume = { requestId: randomUUID(), revision: blocked.revision };
    const response = await waitFor(() => f.host.fetchApi(`/teams/${blocked.id}/resume`, "owner", resume), result => result.status !== 409 || result.body.code !== "members-stopping", 30000);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.status, "planning");
    assert.equal(response.body.revision, blocked.revision + 1);
    assert.notEqual(response.body.workspace, finished.workspace);
    assert.equal(git(response.body.workspace, "rev-parse", "HEAD"), blocked.headCommit);
    assert.equal(git(response.body.workspace, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(finished.workspace, "a.txt"), "utf8"), "Auto-fixed in the preserved legacy workspace\n");
    assert.ok(response.body.members.length >= blocked.members.length, "member evidence remains available across recovery");
    assert.equal(response.body.checks.length, blocked.checks.length, "rejected check evidence is retained");
  } finally { await f.close(); }
});

test("an unchanged required-check failure stops after one repair and owner Continue preserves the run across relay retries", { timeout: 150000 }, async () => {
  const f = await fixture("repeat-failed-check");
  const owner = createRemoteClient({ url: f.host.origin, token: f.host.tokens.owner });
  try {
    const created = await owner.request<TeamView>("/teams", { body: f.create() });
    await f.settled(created.id);
    const blocked = await waitFor(() => f.get(created.id), run => run.status === "blocked" && run.continuable && run.members.every(member => member.status === "stopped"), 30000);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.equal(blocked.blockCode, "repeated-check-failure");
    assert.equal(blocked.reason, "The same required verification command failed again against an unchanged integration commit. No further identical repair was attempted; inspect the check output and continue with owner direction.");
    assert.equal(blocked.continuable, true);
    assert.equal(blocked.round, 1, "An identical failed check must not spend another correction round");
    const failures = blocked.checks.filter(check => check.status === "failed");
    assert.equal(failures.length, 2, "The required command ran again after one correction");
    assert.equal(failures[0].headCommit, failures[1].headCommit, "The second failure is tied to the exact same integration commit");
    assert.ok(blocked.members.every(member => member.status === "stopped"), "Continue is offered only after member exits are confirmed");
    const integrator = blocked.members.find(member => member.role === "integrator" && member.revision === blocked.revision);
    assert.ok(integrator);
    const context = JSON.parse(readFileSync(join(integrator.cwd, ".git", "infinite-team-context.json"), "utf8"));
    assert.deepEqual([context.runId, context.revision], [blocked.id, blocked.revision]);
    assert.match(context.objective, /Create independent files/);
    assert.match(context.feedback, /Configured verification failed/);
    assert.match(context.feedback, /Check 1: failed, exit 17/); assert.ok(context.checks.every(check => (check.status === "passed") !== ("scan" in check)), "only checks that did not pass carry scan");

    const key = readFileSync(f.host.config.keyFile);
    const storedFile = join(f.host.config.stateDir, "teams", `${blocked.id}.sealed`);
    const rewriteStored = async (update: (stored: any) => void) => {
      await f.host.stopApi();
      const stored = unseal<any>(key, `team:${blocked.id}`, readFileSync(storedFile, "utf8"));
      update(stored);
      writeSealed(storedFile, key, `team:${blocked.id}`, stored);
      await f.host.start();
      return f.get(blocked.id);
    };

    for (const role of ["controller", "viewer"] as const) {
      const denied = await f.host.fetchApi(`/teams/${blocked.id}/continue`, role, { requestId: randomUUID(), revision: blocked.revision });
      assert.equal(denied.status, 403);
    }
    const extraField = await f.host.fetchApi(`/teams/${blocked.id}/continue`, "owner", { requestId: randomUUID(), revision: blocked.revision, text: "Review the check.", skipChecks: true });
    assert.equal(extraField.status, 400, "Continue rejects unrecognized fields instead of accepting a check-waiver option");
    const stale = await f.host.fetchApi(`/teams/${blocked.id}/continue`, "owner", { requestId: randomUUID(), revision: blocked.revision + 1 });
    assert.deepEqual([stale.status, stale.body.code], [409, "stale-team-revision"]);

    const legacyPromptTooLargeReason = "The team requirements exceed the prompt limit. Start a new team with consolidated requirements.";
    const uncertain = await rewriteStored(stored => {
      stored.run.blockCode = undefined;
      stored.run.reason = legacyPromptTooLargeReason;
      stored.run.permissionDecisions = [{ status: "uncertain" }];
    });
    assert.equal(uncertain.continuable, false, "An uncertain permission side effect blocks Continue even on a recognized legacy reason");
    const uncertainDenied = await f.host.fetchApi(`/teams/${blocked.id}/continue`, "owner", { requestId: randomUUID(), revision: blocked.revision });
    assert.deepEqual([uncertainDenied.status, uncertainDenied.body.code], [409, "team-continuation-unavailable"]);

    const legacy = await rewriteStored(stored => { stored.run.permissionDecisions = []; });
    assert.equal(legacy.continuable, true, "The exact legacy prompt-limit reason remains recognized without a stored error code");
    for (const recoverable of [
      { code: undefined, reason: "The team exhausted its two correction rounds. Review the check and agent evidence before continuing manually." },
      { code: "agent-blocked", reason: "An agent reported a blocker that needs a new plan." },
      { code: undefined, reason: "An agent exited without a valid structured report. Its task is unresolved." },
    ]) {
      const view = await rewriteStored(stored => { stored.run.blockCode = recoverable.code; stored.run.reason = recoverable.reason; });
      assert.equal(view.continuable, true, `The recognized ${recoverable.code ?? "legacy"} blocked state can continue`);
    }
    const deliveryPending = await rewriteStored(stored => {
      stored.deliveryAttempt = { memberId: randomUUID(), revision: blocked.revision, headCommit: blocked.headCommit! };
    });
    assert.equal(deliveryPending.continuable, false, "A delivery attempt is not replayable through Continue");
    const deliveryDenied = await f.host.fetchApi(`/teams/${blocked.id}/continue`, "owner", { requestId: randomUUID(), revision: blocked.revision });
    assert.deepEqual([deliveryDenied.status, deliveryDenied.body.code], [409, "team-continuation-unavailable"]);
    const goalOwned = await rewriteStored(stored => {
      delete stored.deliveryAttempt;
      stored.run.goal = {};
    });
    assert.equal(goalOwned.continuable, false);
    const goalDenied = await f.host.fetchApi(`/teams/${blocked.id}/continue`, "owner", { requestId: randomUUID(), revision: blocked.revision });
    assert.deepEqual([goalDenied.status, goalDenied.body.code], [409, "goal-owned-team"]);
    const legacyEligible = await rewriteStored(stored => { delete stored.run.goal; });
    assert.equal(legacyEligible.continuable, true);

    const dirtyPath = join(legacyEligible.workspace, "owner-continuation-check.txt");
    writeFileSync(dirtyPath, "retain this edit when continuation is refused\n");
    const dirty = await f.host.fetchApi(`/teams/${blocked.id}/continue`, "owner", { requestId: randomUUID(), revision: legacyEligible.revision });
    assert.equal(dirty.status, 409);
    assert.equal(existsSync(dirtyPath), true, "Continuation refuses dirty work without deleting the owner's edit");
    assert.equal(git(legacyEligible.workspace, "rev-parse", "HEAD"), blocked.headCommit);
    rmSync(dirtyPath);

    const request = { requestId: randomUUID(), revision: legacyEligible.revision, text: " Keep the original requirements and inspect the failed command evidence. " };
    const continued = await owner.request<TeamView>(`/teams/${blocked.id}/continue`, { body: request });
    assert.equal(continued.status, "planning");
    assert.equal(continued.revision, blocked.revision + 1);
    assert.equal(continued.continuable, false);
    assert.equal(continued.objective, blocked.objective);
    assert.equal(continued.baseCommit, blocked.baseCommit);
    assert.equal(continued.workspace, blocked.workspace);
    assert.equal(git(continued.workspace, "rev-parse", "HEAD"), blocked.headCommit);
    assert.equal(git(continued.workspace, "status", "--porcelain"), "");
    assert.equal(continued.tasks.length, 0, "The new revision starts a fresh plan");
    assert.deepEqual(continued.continuations?.[0]?.tasks.map(task => [task.id, task.status, task.summary]),
      blocked.tasks.map(task => [task.id, task.status, task.summary]));
    assert.equal(continued.members.length, blocked.members.length);
    assert.equal(continued.checks.length, blocked.checks.length, "Historical check evidence remains attached to the run");
    assert.equal(continued.steering.at(-1)?.text, "Keep the original requirements and inspect the failed command evidence.");

    await waitFor(() => f.get(blocked.id), run => run.members.some(member => member.role === "project-manager" && member.revision === continued.revision), 30000);
    const active = await f.host.fetchApi(`/teams/${blocked.id}/continue`, "owner", { requestId: randomUUID(), revision: continued.revision });
    assert.equal(active.status, 409, "A live continuation cannot be started twice under a new request ID");
    await f.host.stopApi();
    await f.host.start();
    const retry = await owner.request<TeamView>(`/teams/${blocked.id}/continue`, { body: request });
    assert.equal(retry.revision, continued.revision, "A retry after restart returns the recorded continuation");
    const recovered = await f.get(blocked.id);
    assert.equal(recovered.members.filter(member => member.role === "project-manager" && member.revision === continued.revision).length, 1,
      "Idempotent replay does not create a duplicate planner");

    const conflict = await f.host.fetchApi(`/teams/${blocked.id}/continue`, "owner", { ...request, text: "Different direction" });
    assert.deepEqual([conflict.status, conflict.body.code], [409, "request-conflict"]);
  } finally { owner.close(); await f.close(); }
});

test("a stale read-only event cannot authorize a completed check with another current reason", { timeout: 120000 }, async () => {
  const f = await fixture("success");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const finished = await f.settled(created.body.id);
    await f.host.stopApi();
    const file = join(f.host.config.stateDir, "teams", `${finished.id}.sealed`);
    const key = readFileSync(f.host.config.keyFile);
    const stored = unseal<any>(key, `team:${finished.id}`, readFileSync(file, "utf8"));
    stored.run.status = "blocked";
    stored.run.reason = "A different current failure.";
    stored.run.events.push({ at: new Date().toISOString(), text: LEGACY_READ_ONLY_ROLE_CHANGED_FILES_REASON });
    stored.pending = { id: randomUUID(), kind: "check", revision: stored.run.revision };
    stored.checkHead = undefined;
    writeSealed(file, key, `team:${finished.id}`, stored);

    await f.host.start();
    const blocked = await f.get(finished.id);
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.reason ?? "", /host restarted during a workspace or verification operation/);
    assert.equal(blocked.resumable, false);
    const response = await f.host.fetchApi(`/teams/${blocked.id}/resume`, "owner", { requestId: randomUUID(), revision: blocked.revision });
    assert.equal(response.status, 409);
    assert.equal(response.body.code, "team-reconciliation-required");
  } finally { await f.close(); }
});

test("a legacy-looking unknown pending operation with delivery intent remains reconciliation-only", { timeout: 120000 }, async () => {
  const f = await fixture("success");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const finished = await f.settled(created.body.id);
    await f.host.stopApi();
    const file = join(f.host.config.stateDir, "teams", `${finished.id}.sealed`);
    const key = readFileSync(f.host.config.keyFile);
    const stored = unseal<any>(key, `team:${finished.id}`, readFileSync(file, "utf8"));
    stored.run.status = "blocked";
    stored.run.reason = LEGACY_READ_ONLY_ROLE_CHANGED_FILES_REASON;
    stored.pending = { id: randomUUID(), kind: "result", revision: stored.run.revision };
    stored.checkHead = undefined;
    stored.deliveryAttempt = { memberId: "unknown-delivery-member", revision: stored.run.revision, headCommit: stored.run.headCommit };
    writeSealed(file, key, `team:${finished.id}`, stored);

    await f.host.start();
    const blocked = await f.get(finished.id);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.resumable, false);
    const response = await f.host.fetchApi(`/teams/${blocked.id}/resume`, "owner", { requestId: randomUUID(), revision: blocked.revision });
    assert.equal(response.status, 409);
    assert.equal(response.body.code, "team-reconciliation-required");
  } finally { await f.close(); }
});

test("a check past teams.checkMinutes blocks a resumable run without spending a correction round", { timeout: 120000 }, async () => {
  const f = await fixture("lifecycle", undefined, { teams: { checkMinutes: 0.05 } });
  let checkPid: number | undefined;
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const id = created.body.id;
    await waitFor(async () => existsSync(join(f.receipts, "check-ready.json")), Boolean, 30000);
    checkPid = JSON.parse(readFileSync(join(f.receipts, "check-ready.json"), "utf8")).pid;
    const checking = await f.get(id);
    const blocked = await waitFor(() => f.get(id), run => run.status === "blocked", 30000);
    assert.equal(blocked.reason, checkTimeoutReason, JSON.stringify(blocked));
    assert.equal(blocked.round, 0, "A host timeout is not an agent correction round");
    assert.equal(blocked.members.length, checking.members.length, "No repair member is started for a timeout");
    assert.equal(blocked.checks.at(-1)?.status, "interrupted", JSON.stringify(blocked.checks.map(check => check.status)));
    await waitFor(async () => { try { process.kill(checkPid!, 0); return false; } catch { return true; } }, exited => exited, 5000);
    writeFileSync(join(f.receipts, "check-release"), "continue", { mode: 0o600 });
    const resume = { requestId: randomUUID(), revision: blocked.revision };
    const resumed = await waitFor(() => f.host.fetchApi(`/teams/${id}/resume`, "owner", resume), response => response.body?.code !== "members-stopping", 15000);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.revision, blocked.revision + 1);
  } finally {
    if (checkPid) { try { process.kill(-checkPid, "SIGKILL"); } catch { } }
    await f.close();
  }
});

test("pausing a running check waits for its abort and resumes once without a late completion reopening the paused run", { timeout: 120000 }, async () => {
  const f = await fixture("lifecycle");
  let checkPid: number | undefined;
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const id = created.body.id;
    const checking = await waitFor(() => f.get(id), run => run.status === "verifying" && run.checks.some(check => check.status === "running") && existsSync(join(f.receipts, "check-ready.json")), 30000);
    checkPid = JSON.parse(readFileSync(join(f.receipts, "check-ready.json"), "utf8")).pid;
    assert.ok(checkPid && checkPid > 1);
    const pause = { requestId: randomUUID(), revision: checking.revision };
    const paused = await f.host.fetchApi(`/teams/${id}/pause`, "owner", pause);
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    assert.equal(paused.body.status, "paused");
    const settled = await waitFor(() => f.get(id), run => run.status === "paused" && run.reason === undefined && run.checks.some(check => check.status === "interrupted"), 10000);
    await waitFor(async () => { try { process.kill(checkPid!, 0); return false; } catch { return true; } }, exited => exited, 5000);
    assert.equal(settled.review, undefined);
    assert.ok(settled.members.every(member => member.role !== "reviewer"));
    const duplicatePause = await f.host.fetchApi(`/teams/${id}/pause`, "owner", pause);
    assert.equal(duplicatePause.body.status, "paused");
    assert.equal(duplicatePause.body.revision, checking.revision);
    assert.equal(checkpoints(duplicatePause.body).length, 1);
    assert.match(checkpoints(duplicatePause.body)[0]!, /paused.*Verification is unresolved.*Cleanup awaits process checks/);
    writeFileSync(join(f.receipts, "check-release"), "continue", { mode: 0o600 });
    const resume = { requestId: randomUUID(), revision: checking.revision };
    const resumed = await f.host.fetchApi(`/teams/${id}/resume`, "owner", resume);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.revision, checking.revision + 1);
    assert.equal((await f.host.fetchApi(`/teams/${id}/resume`, "owner", resume)).body.revision, resumed.body.revision);
    const oldPauseRetry = await f.host.fetchApi(`/teams/${id}/pause`, "owner", pause);
    assert.equal(oldPauseRetry.body.revision, resumed.body.revision);
    assert.notEqual(oldPauseRetry.body.status, "paused", "Replaying an accepted old action must not apply it to the new revision");
    const finished = await f.settled(id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.equal(finished.review?.revision, 2);
    assert.ok(finished.checks.some(check => check.revision === 1 && check.status === "interrupted"));
    assert.ok(finished.checks.filter(check => check.revision === 2).every(check => check.status === "passed"));
    assert.equal(checkpoints(finished).length, 2);
    assert.match(checkpoints(finished)[1]!, /revision 2.*verified commit/);
  } finally {
    if (checkPid) { try { process.kill(-checkPid, "SIGKILL"); } catch { } }
    await f.close();
  }
});

test("steering cannot disguise a check interrupted by API restart as a new planning run", { timeout: 60000 }, async () => {
  const f = await fixture("lifecycle");
  let checkPid: number | undefined;
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const id = created.body.id;
    const checking = await waitFor(() => f.get(id), run => run.status === "verifying" && run.checks.some(check => check.status === "running") && existsSync(join(f.receipts, "check-ready.json")), 30000);
    checkPid = JSON.parse(readFileSync(join(f.receipts, "check-ready.json"), "utf8")).pid;
    assert.ok(checkPid && checkPid > 1);
    await f.host.stopApi(); await f.host.start();
    const recovered = await f.get(id);
    assert.equal(recovered.status, "blocked");
    assert.ok(recovered.checks.some(check => check.status === "interrupted"));
    const response = await f.host.fetchApi(`/teams/${id}/steer`, "owner", {
      requestId: randomUUID(), revision: checking.revision, text: "Continue with the revised request.",
    });
    assert.equal(response.status, 409, "An orphaned check must require reconciliation rather than claim replanning");
    assert.equal(response.body.code, "team-reconciliation-required");
    const resume = await f.host.fetchApi(`/teams/${id}/resume`, "owner", { requestId: randomUUID(), revision: checking.revision });
    assert.equal(resume.status, 409, "An interrupted pending check is not a proven completed verification failure");
    assert.equal(resume.body.code, "team-reconciliation-required");
    const unchanged = await f.get(id);
    assert.equal(unchanged.status, "blocked");
    assert.equal(unchanged.revision, checking.revision);
    assert.deepEqual(unchanged.steering, checking.steering);
    assert.equal(unchanged.members.length, checking.members.length);
    assert.equal(checkpoints(unchanged).length, 1);
    assert.match(checkpoints(unchanged)[0]!, /blocked.*Verification was interrupted.*Cleanup awaits process checks/);
    assert.equal(unchanged.review, undefined);
  } finally {
    if (checkPid) { try { process.kill(-checkPid, "SIGKILL"); } catch { } }
    await f.close();
  }
});
