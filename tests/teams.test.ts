import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { waitFor } from "./helpers.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { TeamError, applyTeamBriefTitle } from "../packages/host/src/teams.js";
import type { Config } from "../packages/host/src/types.js";
import { type TeamBrief, type TeamMember, type TeamRun, type TeamTask } from "../packages/host/src/team-types.js";
import type { ProjectSourceService, ProjectSourceStatus } from "../packages/host/src/project-source.js";
import type { HandoffPolicy, TeamHandoffContext } from "../packages/host/src/handoff-types.js";
import { git, limitLineup as fallbackLineup, fixture } from "./team-fixture.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { Manager } from "../packages/host/src/manager.js";

test("team session creation refuses native continuation for other providers or roles", () => {
  const manager = Object.create(Manager.prototype) as Manager;
  Object.defineProperty(manager, "config", { value: { teams: {} } });
  const request = {
    requestId: randomUUID(),
    provider: "codex" as const,
    projectId: "project",
    title: "Coordinator",
    prompt: "Continue",
    continuation: { nativeSessionId: randomUUID(), mode: "resume" as const },
  };
  const assignment = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "permission-coordinator" as const };
  assert.throws(() => manager.createTeamSession(request, assignment, "workspace"), error =>
    error instanceof Error && error.message.includes("only supported for Claude Code") && (error as Error & { status?: number }).status === 400);
  assert.throws(() => manager.createTeamSession({ ...request, provider: "claude" }, { ...assignment, role: "implementer" }, "workspace"), error =>
    error instanceof Error && error.message.includes("only supported for permission or mission coordinators") && (error as Error & { status?: number }).status === 400);
});

test("team session creation checks its header fields", async () => {
  const manager = Object.create(Manager.prototype) as Manager;
  const root = mkdtempSync(join(tmpdir(), "infinite-header-"));
  try {
    const cwd = join(root, "member");
    mkdirSync(cwd);
    Object.defineProperty(manager, "config", { value: { teams: { workspaceDir: root } } });
    Object.defineProperty(manager, "sessionQueues", { value: new Map() }); Object.defineProperty(manager, "pendingCreates", { value: new Set() }); Object.defineProperty(manager, "createAdmission", { value: Promise.resolve(), writable: true });
    const seen: unknown[] = [];
    Object.defineProperty(manager, "createOnce", { value: async (request: unknown) => { seen.push(request); return request; } });
    const request = { requestId: randomUUID(), provider: "claude" as const, projectId: "project", title: "Member", prompt: "Work" };
    const assignment = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer" as const };
    const header = await manager.createTeamSession(request, assignment, cwd, undefined, root, false, { purpose: "gate", configId: "a".repeat(64) }) as unknown as Record<string, unknown>;
    assert.equal(header.purpose, "gate");
    assert.equal(header.configId, "a".repeat(64));
    const plain = await manager.createTeamSession(request, assignment, cwd, undefined, root, false, {}) as unknown as Record<string, unknown>;
    assert.equal("purpose" in plain, false);
    assert.equal("configId" in plain, false);
    assert.equal("purpose" in (seen[1] as object), false);
    const refused = (error: unknown) =>
      error instanceof Error && (error as Error & { status?: number }).status === 400;
    assert.throws(() => manager.createTeamSession(request, assignment, cwd, undefined, root, false, { purpose: "learning" as never }), refused);
    assert.throws(() => manager.createTeamSession(request, assignment, cwd, undefined, root, false, { configId: "abc" }), refused);
    assert.throws(() => manager.createTeamSession(request, assignment, cwd, undefined, root, false, { configId: "A".repeat(64) }), refused);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a GitHub project run clones the mirror head without reading the project tree", { timeout: 90000 }, async () => {
  const f = await fixture("success", undefined, {}, { noServer: true });
  try {
    writeFileSync(join(f.source, "untracked.txt"), "This must not affect a mirror-based run.\n");
    const mirror = join(f.host.root, "source-mirror.git");
    git(f.source, "clone", "--bare", f.source, mirror);
    const status: ProjectSourceStatus = { mode: "github", repository: "example/app", baseBranch: "main", mirrorHead: f.base };
    const refreshed: string[] = [];
    const refreshOptions: unknown[] = [];
    const source: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> = {
      refresh: async (projectId, options) => { refreshed.push(projectId); refreshOptions.push(options); return status; },
      mirrorPath: projectId => { assert.equal(projectId, "rehearsal"); return mirror; },
      isGithub: projectId => projectId === "rehearsal",
      status: () => status,
    };
    const teams = await f.openTeamService({ source });
    const created = await teams.create(f.create());
    const run = await waitFor(() => Promise.resolve(teams.get(created.id)), current => Boolean(current.baseCommit) || current.status === "blocked", 30000);
    assert.equal(run.baseCommit, f.base);
    assert.ok(run.events.some(event => event.text === "Isolated project ready. Starting the project manager."));
    assert.equal(git(run.workspace, "remote"), "", "The integration clone must not retain the mirror as origin");
    assert.deepEqual(refreshed, ["rehearsal"]);
    assert.deepEqual(refreshOptions, [undefined], "A new run must force a refresh instead of applying a max-age cache");
    assert.equal(git(f.source, "status", "--porcelain=v1", "--untracked-files=all"), "?? untracked.txt", "The project tree was not used as the team source");
  } finally { await f.close(); }
});

test("a member receives only the graph checkpoint completed for its prepared checkout head", { timeout: 90000 }, async () => {
  const f = await fixture("success", fallbackLineup, {}, { noServer: true });
  try {
    const checkpoints: { projectId: string; root: string; head: string; lane: string }[] = [];
    const teams = await f.openTeamService({ graphs: { refresh: async (projectId, root, head, lane) => {
      checkpoints.push({ projectId, root, head, lane });
      return { status: "ready", requestedHead: head, head, graphPath: "/graph-cache/current.json", mode: "initial" };
    } } });
    const created = await teams.create(f.create());
    const run = await waitFor(() => Promise.resolve(teams.get(created.id)), value => {
      const manager = value.members.find(member => member.role === "project-manager");
      return Boolean(manager && existsSync(join(f.receipts, `${manager.memberId}.json`)));
    }, 30000);
    const member = run.members.find(item => item.role === "project-manager")!;
    const launch = JSON.parse(readFileSync(join(f.receipts, `${member.memberId}.json`), "utf8")) as { prompt: string };
    assert.deepEqual(checkpoints.map(({ projectId, head, lane }) => ({ projectId, head, lane })), [
      { projectId: "rehearsal", head: f.base, lane: `run-${created.id}` },
    ]);
    assert.match(launch.prompt, /Repository graph checkpoint: available at \/graph-cache\/current\.json/);
    assert.match(launch.prompt, new RegExp(`exact checkout head ${f.base}`));
  } finally { await f.close(); }
});

test("a GitHub project blocks when its first refresh has no mirror head", { timeout: 90000 }, async () => {
  const f = await fixture("success", undefined, {}, { noServer: true });
  try {
    const status: ProjectSourceStatus = { mode: "github", repository: "example/app", baseBranch: "main" };
    const source: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> = {
      refresh: async () => status,
      mirrorPath: () => assert.fail("A missing mirror head must not be cloned"),
      isGithub: () => true,
      status: () => status,
    };
    const teams = await f.openTeamService({ source });
    const created = await teams.create(f.create());
    const blocked = await waitFor(() => Promise.resolve(teams.get(created.id)), current => current.status === "blocked", 30000);
    assert.match(blocked.reason ?? "", /no copy of this repository from GitHub yet/);
  } finally { await f.close(); }
});

test("moved-base delivery recovery clears change summaries tied to the previous head", { timeout: 90000 }, async () => {
  const f = await fixture("delivery-fast", fallbackLineup, {}, { deliveryMode: "pr", noServer: true });
  try {
    const mirror = join(f.host.root, "source-mirror.git");
    git(f.source, "clone", "--bare", f.source, mirror);
    const branch = "infinite/team-delivery-recovery-test";
    const id = randomUUID(), memberId = randomUUID(), at = new Date().toISOString();
    const runRoot = join(f.host.config.teams!.workspaceDir, id);
    const workspace = join(runRoot, "integration");
    mkdirSync(dirname(workspace), { recursive: true, mode: 0o700 });
    git(f.source, "clone", "--no-hardlinks", f.source, workspace);
    git(workspace, "remote", "remove", "origin");
    git(workspace, "checkout", "-b", branch);
    const headCommit = git(workspace, "rev-parse", "HEAD");
    const cwd = join(runRoot, "members", memberId);
    mkdirSync(dirname(cwd), { recursive: true, mode: 0o700 });
    git(workspace, "clone", "--no-hardlinks", workspace, cwd);
    git(cwd, "remote", "remove", "origin");

    git(f.source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null",
      "commit", "--allow-empty", "-m", "Move the base");
    const movedBase = git(f.source, "rev-parse", "HEAD");
    git(mirror, "fetch", "--no-tags", "--", f.source, "+refs/heads/main:refs/heads/main");
    const sourceStatus: ProjectSourceStatus = { mode: "github", repository: "example/app", baseBranch: "main", mirrorHead: movedBase };
    const source: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> = {
      refresh: async () => sourceStatus,
      mirrorPath: () => mirror,
      isGithub: () => true,
      status: () => sourceStatus,
    };
    const teams = await f.openTeamService({ source, start: false });
    const delivery = structuredClone(f.host.config.projects.find(project => project.id === "rehearsal")!.team!.delivery!);
    const member: TeamMember = { runId: id, memberId, revision: 1, role: "delivery", provider: "codex", sessionId: randomUUID(),
      title: "delivery: Inspect publication state", status: "reported", cwd, baseCommit: headCommit, prompt: "", cursor: 0,
      stopRequestId: randomUUID(), startedAt: at,
      report: { kind: "delivery-reconciliation", headCommit, repository: "example/app", branch, baseHeadCommit: movedBase,
        disposition: "no-publication", summary: "No publication exists and the base moved." } };
    const task: TeamTask = { id: "readme", title: "Update the README", instructions: "Update the README.", paths: ["README.md"], dependsOn: [],
      revision: 1, status: "integrated", changedPaths: { paths: ["README.md"], truncated: false } };
    const priorTask: TeamTask = { id: "prior-readme", title: "Earlier README update", instructions: "Update the README.", paths: ["README.md"], dependsOn: [],
      revision: 0, status: "integrated", changedPaths: { paths: ["README.md"], truncated: false } };
    const run: TeamRun = { id, projectId: "rehearsal", provider: "codex", title: "Update the README", objective: "Update the README safely.",
      parallelism: 1, parallelismCeiling: 4, revision: 1, status: "delivering", createdAt: at, updatedAt: at, workspace, branch,
      baseCommit: f.base, headCommit, tasks: [task], members: [member], decisions: [], checks: [], steering: [], events: [], round: 0,
      continuations: [{ revision: 0, requestId: randomUUID(), at, reason: "Earlier implementation round.", baseCommit: f.base, headCommit: f.base, tasks: [priorTask] }],
      lineup: structuredClone(fallbackLineup), delivery, review: { verdict: "approved", summary: "Reviewed the recorded head.", revision: 1 },
      changes: { headCommit, recordedAt: at, files: [{ path: "README.md", status: "modified", added: 1, removed: 0 }], truncated: false } };
    const stored = { run, fingerprint: "fixture", receipts: {}, prepared: true, root: f.host.config.teams!.workspaceDir,
      checkHead: headCommit, deliveryAttempt: { memberId, revision: 1, headCommit } };
    const internals = teams as unknown as { records: Map<string, typeof stored>; consume(stored: typeof stored, member: TeamMember): void };
    internals.records.set(id, stored);
    internals.consume(stored, member);

    const rebased = await waitFor(() => Promise.resolve(teams.get(id)), view => view.revision === 2 && view.deliveryRecovery?.status === "replanning" &&
      view.members.some(current => current.role === "integrator") && !view.pendingOperation, 30000);
    assert.equal(rebased.baseCommit, movedBase);
    assert.equal(rebased.headCommit, movedBase);
    assert.equal(rebased.changes, undefined, "the previous base-to-head summary is not shown for the fresh baseline");
    assert.ok(rebased.continuations?.flatMap(continuation => continuation.tasks).every(previous => previous.changedPaths === undefined),
      "task path summaries from the replaced range are cleared from current and retained continuation tasks");

    const persisted = unseal<typeof stored>(readFileSync(f.host.config.keyFile), `team:${id}`,
      readFileSync(join(f.host.config.stateDir, "teams", `${id}.sealed`), "utf8"));
    assert.equal(persisted.run.changes, undefined);
    assert.ok(persisted.run.continuations?.flatMap(continuation => continuation.tasks).every(previous => previous.changedPaths === undefined));
    assert.equal(persisted.run.deliveryRecovery?.status, "replanning");
  } finally { await f.close(); }
});

test("a failed GitHub fetch records a stale base and event while using the last mirror head", { timeout: 90000 }, async () => {
  const f = await fixture("success", undefined, {}, { noServer: true });
  try {
    const mirror = join(f.host.root, "source-mirror.git");
    git(f.source, "clone", "--bare", f.source, mirror);
    const status: ProjectSourceStatus = { mode: "github", repository: "example/app", baseBranch: "main", mirrorHead: f.base,
      fetchedAt: "2026-10-20T12:00:00.000Z", pending: { reason: "fetch-failed", category: "network", since: "2026-10-20T12:01:00.000Z" } };
    const source: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> = {
      refresh: async () => status,
      mirrorPath: () => mirror,
      isGithub: () => true,
      status: () => status,
    };
    const teams = await f.openTeamService({ source });
    const created = await teams.create(f.create());
    const run = await waitFor(() => Promise.resolve(teams.get(created.id)), current => Boolean(current.baseCommit) || current.status === "blocked", 30000);
    assert.deepEqual(run.baseStale, { fetchedAt: status.fetchedAt, reason: "fetch-failed", category: "network" });
    assert.ok(run.events.some(event => event.text === "GitHub could not be reached; the run starts from the last fetched base."));
  } finally { await f.close(); }
});

test("a GitHub handoff clones its checkpoint from the project tree when the checkpoint is absent from the mirror", { timeout: 90000 }, async () => {
  const f = await fixture("success", fallbackLineup, {}, { noServer: true });
  try {
    const mirror = join(f.host.root, "source-mirror.git");
    git(f.source, "clone", "--bare", f.source, mirror);
    writeFileSync(join(f.source, "handoff-checkpoint.txt"), "The committed handoff checkpoint must be preserved.\n");
    git(f.source, "add", "handoff-checkpoint.txt");
    git(f.source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "commit", "-m", "Commit handoff checkpoint");
    const checkpointHead = git(f.source, "rev-parse", "HEAD");
    assert.throws(() => git(mirror, "cat-file", "-e", `${checkpointHead}^{commit}`), "The checkpoint is intentionally absent from the GitHub mirror");

    const project = f.host.config.projects.find(candidate => candidate.id === "rehearsal")!;
    project.team = { ...project.team!, handoff: "auto" };
    const projectTeam = structuredClone(project.team);
    const sourceSessionId = randomUUID();
    const handoff: TeamHandoffContext = {
      sourceSessionId, checkpointHead, deadlineAt: new Date(Date.now() + 60_000).toISOString(), maxMembers: 16, project: projectTeam,
    };
    const policy: HandoffPolicy = {
      sourceSessionId, projectId: project.id, path: realpathSync(project.path), userRequest: "Keep the committed handoff checkpoint.",
      lineup: fallbackLineup, project: projectTeam, workspaceDir: f.host.config.teams!.workspaceDir,
      commandPrefix: f.host.config.teams?.commandPrefix, maxMinutes: 60, maxMembers: 16, parallelism: 2,
    };
    let refreshCalls = 0;
    const status: ProjectSourceStatus = { mode: "github", repository: "example/app", baseBranch: "main", mirrorHead: f.base };
    const source: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> = {
      refresh: async () => { refreshCalls++; return status; },
      mirrorPath: () => mirror,
      isGithub: () => true,
      status: () => status,
    };
    const teams = await f.openTeamService({ source });
    const created = await teams.createForHandoff(f.create(), handoff, policy);
    const run = await waitFor(() => Promise.resolve(teams.get(created.id)), current => Boolean(current.baseCommit) || current.status === "blocked", 30000);
    assert.equal(run.baseCommit, checkpointHead);
    assert.equal(git(run.workspace, "show", `HEAD:handoff-checkpoint.txt`), "The committed handoff checkpoint must be preserved.");
    assert.equal(refreshCalls, 0, "A handoff uses its checkpoint instead of refreshing or cloning the GitHub mirror");
  } finally { await f.close(); }
});

test("a GitHub mission continuation fetches a new ancestor mirror head without moving the parent checkout", { timeout: 30000 }, async () => {
  const f = await fixture("success", fallbackLineup, {}, { noServer: true });
  try {
    const mirror = join(f.host.root, "source-mirror.git");
    git(f.source, "clone", "--bare", f.source, mirror);
    const parentId = randomUUID(), branch = "infinite/team-parent-test";
    const parentWorkspace = join(f.host.config.teams!.workspaceDir, parentId, "integration");
    mkdirSync(join(f.host.config.teams!.workspaceDir, parentId), { recursive: true, mode: 0o700 });
    git(f.source, "clone", "--no-local", "--no-hardlinks", "--", mirror, parentWorkspace);
    git(parentWorkspace, "remote", "remove", "origin");
    git(parentWorkspace, "checkout", "-b", branch, f.base);
    const parentHeadBefore = git(parentWorkspace, "rev-parse", "HEAD");
    const parentBranchBefore = git(parentWorkspace, "symbolic-ref", "--short", "HEAD");
    const parentRefsBefore = git(parentWorkspace, "for-each-ref", "--format=%(refname) %(objectname)", "refs");
    writeFileSync(join(f.source, "mirror-update.txt"), "The base advanced after the parent run started.\n");
    git(f.source, "add", "mirror-update.txt");
    git(f.source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "commit", "-m", "Advance mirror base");
    const mirrorHead = git(f.source, "rev-parse", "HEAD");
    git(mirror, "fetch", "--no-tags", "--", f.source, "+refs/heads/main:refs/heads/main");
    const refreshOptions: unknown[] = [];
    const status: ProjectSourceStatus = { mode: "github", repository: "example/app", baseBranch: "main", mirrorHead };
    const source: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> = {
      refresh: async (_projectId, options) => { refreshOptions.push(options); return status; },
      mirrorPath: () => mirror,
      isGithub: () => true,
      status: () => status,
    };
    const teams = await f.openTeamService({ source });
    const at = new Date().toISOString();
    const parent: TeamRun = { id: parentId, projectId: "rehearsal", provider: "codex", missionId: "mission-test", title: "Parent run", objective: "Keep the parent base.",
      parallelism: 1, revision: 1, status: "ready-for-review", createdAt: at, updatedAt: at, workspace: parentWorkspace, branch, baseCommit: f.base, headCommit: f.base,
      tasks: [], members: [], decisions: [], checks: [], steering: [], events: [], round: 0 };
    const internal = teams as unknown as { records: Map<string, unknown> };
    internal.records.set(parentId, { run: parent, fingerprint: "fixture", receipts: {}, prepared: true, root: f.host.config.teams!.workspaceDir });
    const request = f.create();
    const created = await teams.createForMission(request, "mission-test", fallbackLineup, { baseRunId: parentId });
    const continuation = await waitFor(() => Promise.resolve(teams.get(created.id)), run => Boolean(run.baseCommit) || run.status === "blocked", 10000);
    assert.equal(continuation.baseCommit, f.base);
    assert.deepEqual(continuation.baseBehind, { mirrorHead });
    assert.deepEqual(refreshOptions, [{ maxAgeMs: 60_000 }]);
    assert.equal(git(parentWorkspace, "cat-file", "-t", mirrorHead), "commit");
    assert.equal(git(parentWorkspace, "rev-parse", "HEAD"), parentHeadBefore);
    assert.equal(git(parentWorkspace, "symbolic-ref", "--short", "HEAD"), parentBranchBefore);
    assert.equal(git(parentWorkspace, "for-each-ref", "--format=%(refname) %(objectname)", "refs"), parentRefsBefore);
  } finally { await f.close(); }
});

test("team runs use readable names and exact root permissions under a strict umask", { timeout: 120000 }, async () => {
  const root = realpathSync(mkdtempSync("/tmp/inf-team-modes-"));
  const workspaceDir = join(root, "first", "second", "teams");
  const previousUmask = process.umask(0o077);
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    f = await fixture("success", undefined, { teams: { workspaceDir,
      commandPrefix: { command: process.execPath, args: [resolve("tests/fixtures/team-agent.mjs"), "--command-prefix", root] },
    } });
    const firstRequest = f.create();
    const firstCreated = await f.host.fetchApi("/teams", "owner", firstRequest);
    const first = await f.settled(firstCreated.body.id);
    assert.equal(first.status, "ready-for-review", JSON.stringify(first));
    const firstName = `${first.createdAt.slice(0, 10)}-implement-a-small-feature-${first.id.slice(0, 8)}`;
    assert.equal(realpathSync(first.workspace), realpathSync(join(f.host.config.teams!.workspaceDir, `rehearsal-${firstName}`, "integration")));
    assert.equal(first.branch, `infinite/team-implement-a-small-feature-${first.id.slice(0, 8)}`);
    for (const directory of [workspaceDir, dirname(workspaceDir), dirname(dirname(workspaceDir))])
      assert.equal(statSync(directory).mode & 0o777, 0o750);

    const teamworkRoot = await f.enrollTeamwork({ sharedGroup: true }, "Projects/teamwork");
    const secondRequest = f.create();
    const secondCreated = await f.host.fetchApi("/teams", "owner", secondRequest);
    const second = await f.settled(secondCreated.body.id);
    assert.equal(second.status, "ready-for-review", JSON.stringify(second));
    const secondName = `${second.createdAt.slice(0, 10)}-implement-a-small-feature-${second.id.slice(0, 8)}`;
    assert.equal(realpathSync(second.workspace), realpathSync(join(teamworkRoot, secondName, "integration")));
    assert.equal(second.branch, `infinite/team-implement-a-small-feature-${second.id.slice(0, 8)}`);
    assert.equal(statSync(teamworkRoot).mode & 0o777, 0o750);
    assert.equal(statSync(dirname(teamworkRoot)).mode & 0o777, 0o750);
  } finally {
    process.umask(previousUmask);
    try { await f?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("request titles are named asynchronously and briefs take over model-owned titles", { timeout: 120000 }, async () => {
  const root = mkdtempSync("/tmp/inf-team-title-model-");
  const keyFile = join(root, "model-key"), requests: Record<string, any>[] = [];
  writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  const model = createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "Review reporting flow" }] }] }));
  });
  await new Promise<void>((resolve, reject) => { model.once("error", reject); model.listen(0, "127.0.0.1", resolve); });
  const address = model.address();
  if (!address || typeof address === "string") throw new Error("Title fixture needs a TCP address");
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    f = await fixture("success", undefined, { summaries: { model: "example-writer", apiKeyFile: keyFile, baseUrl: `http://127.0.0.1:${address.port}` } } as unknown as Partial<Config>);
    const objective = "Improve how owners review generated reports before they reach /home/dev/example/private.txt\nKeep the existing export format.";
    const fallback = f.create(); fallback.title = objective.trim().split("\n")[0]!.slice(0, 100).trim(); fallback.objective = objective;
    const created = await f.host.fetchApi("/teams", "owner", fallback);
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const named = await waitFor(() => f!.get(created.body.id), run => run.titleSource === "model" && run.title === "Review reporting flow", 30000);
    assert.equal(named.objective, objective, "The full request remains saved on the run");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.store, false);
    assert.equal(requests[0]!.input, "Improve how owners review generated reports before they reach [local path omitted]\nKeep the existing export format.");

    const run = structuredClone(named) as unknown as TeamRun;
    const brief: TeamBrief = { title: "Evidence-backed report updates", problem: "Reports lack a clear review path.", evidence: [{ source: "Repository review", observation: "The report page has no review summary." }],
      dataShape: "A report with a status and reviewer note.", acceptance: ["The review state is visible."], expectedOutcome: "Owners can assess reports quickly.", uiChanges: true };
    applyTeamBriefTitle(run, brief);
    assert.equal(run.title, brief.title);
    assert.equal(run.titleSource, "brief");
    assert.equal(run.objective, objective);

    const ownerRequest = f.create(); ownerRequest.title = "Owner chosen title"; ownerRequest.objective = "Create two independent files and verify their integrated contents.";
    const ownerCreated = await f.host.fetchApi("/teams", "owner", ownerRequest);
    assert.ok([200, 201].includes(ownerCreated.status), JSON.stringify(ownerCreated.body));
    const ownerRun = await f.get(ownerCreated.body.id);
    assert.equal(ownerRun.title, "Owner chosen title");
    assert.equal(ownerRun.titleSource, undefined);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(requests.length, 1, "Owner-written titles do not invoke the naming model");
  } finally {
    try { await f?.close(); } finally {
      model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }
});

for (const completion of ["cancelled", "superseded"] as const)
test(`a ${completion} plan completion preserves the team title and still records its brief`, () => {
  const run = { title: "Model title", titleSource: "model", status: completion === "cancelled" ? "cancelled" : "planning", revision: 2 } as TeamRun;
  const brief: TeamBrief = { title: "Brief title", problem: "Reports need review", evidence: [{ source: "Repository", observation: "Review is missing" }],
    dataShape: "Report status", acceptance: ["Review is visible"], expectedOutcome: "Reports can be reviewed", uiChanges: true };
  applyTeamBriefTitle(run, brief, completion === "superseded" ? 1 : 2);
  assert.equal(run.title, "Model title");
  assert.equal(run.titleSource, "model");
  assert.deepEqual(run.brief, brief, "Recording the completed plan's brief keeps its existing semantics");
});

for (const unsafe of ["root", "parent"] as const)
test(`default runs refuse a group-writable ${unsafe} until its permissions are repaired`, { timeout: 120000 }, async () => {
  const root = realpathSync(mkdtempSync("/tmp/inf-team-root-"));
  const parent = join(root, "parent"), workspaceDir = join(parent, "teams");
  mkdirSync(parent, { mode: 0o750 });
  mkdirSync(workspaceDir, { mode: 0o750 });
  chmodSync(parent, 0o750);
  chmodSync(workspaceDir, 0o750);
  const unsafeDirectory = unsafe === "root" ? workspaceDir : parent;
  chmodSync(unsafeDirectory, 0o770);
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    f = await fixture("success", undefined, { teams: { workspaceDir,
      commandPrefix: { command: process.execPath, args: [resolve("tests/fixtures/team-agent.mjs"), "--command-prefix", root] },
    } });
    const refused = await f.host.fetchApi("/teams", "owner", f.create());
    assert.deepEqual([refused.status, refused.body.code], [409, "team-root-unsafe"]);
    assert.deepEqual(readdirSync(workspaceDir), []);
    assert.equal(statSync(unsafeDirectory).mode & 0o777, 0o770, "the host must not repair an existing unsafe directory");

    chmodSync(unsafeDirectory, 0o750);
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const finished = await f.settled(created.body.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
  } finally { try { await f?.close(); } finally { rmSync(root, { recursive: true, force: true }); } }
});

for (const unsafe of ["parent", "anchor"] as const)
test(`teamwork preparation refuses a group-writable ${unsafe}`, { timeout: 120000 }, async () => {
  const f = await fixture("success");
  try {
    const parent = join(dirname(f.source), "Projects");
    mkdirSync(parent);
    const teamworkRoot = await f.enrollTeamwork({ sharedGroup: true }, "Projects/teamwork");
    assert.ok(teamworkRoot);
    chmodSync(unsafe === "parent" ? parent : dirname(f.source), 0o770);
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.deepEqual([created.status, created.body.code], [409, "team-root-unsafe"]);
  } finally { await f.close(); }
});

test("a lifecycle run cannot be bundled before review", { timeout: 60000 }, async () => {
  const f = await fixture("lifecycle");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status));
    const checking = await waitFor(() => f.get(created.body.id), run => run.status === "verifying" && run.checks.some(check => check.status === "running"), 30000);
    const response = await f.host.fetchApi(`/teams/${checking.id}/bundle`);
    assert.deepEqual([response.status, response.body.code], [409, "team-not-ready"]);
  } finally { await f.close(); }
});

test("a blocked worker report is diagnosed by a bounded PM recovery while sibling evidence is retained", { timeout: 120000 }, async () => {
  const f = await fixture("agent-blocked-once");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const stopping = await waitFor(() => f.get(created.body.id), run => run.status === "blocked" || run.recovery?.status === "stopping", 30000);
    assert.equal(stopping.status, "planning", JSON.stringify(stopping));
    assert.equal(stopping.recovery?.status, "stopping");
    assert.equal(stopping.recovery?.attempts, 1);
    assert.equal(stopping.recovery?.source.code, "agent-blocked");
    assert.equal(stopping.recovery?.source.reportKind, "blocked");

    await f.host.stopApi(); await f.host.start();
    const restarted = await f.get(created.body.id);
    assert.equal(restarted.status, "planning");
    assert.equal(restarted.recovery?.status, "stopping", "Restart retains the confirmed-stop barrier without exposing a terminal blocked run");
    const finished = await f.settled(created.body.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.equal(finished.revision, stopping.revision + 1);
    assert.equal(finished.recovery?.status, "complete");
    assert.equal(finished.recovery?.attempts, 1);
    assert.equal(finished.recovery?.source.memberId, stopping.recovery?.source.memberId);
    assert.equal(finished.members.filter(member => member.role === "project-manager").length, 2);
    const blocked = finished.members.find(member => member.memberId === finished.recovery?.source.memberId);
    assert.equal(blocked?.status, "stopped");
    assert.equal(blocked?.report?.kind, "blocked", "the recovery keeps the original report as evidence");
    const sibling = finished.members.find(member => member.revision === stopping.revision && member.taskId === "b");
    assert.equal(sibling?.report?.kind, "result", "an independent report remains available after replanning");
    assert.equal(readFileSync(join(finished.workspace, "a.txt"), "utf8"), "revision 2\n");
    assert.equal(readFileSync(join(finished.workspace, "b.txt"), "utf8"), "revision 2\n");
  } finally { await f.close(); }
});

test("a transient result-operation failure resumes from the clean integration head in the same run", { timeout: 150000 }, async () => {
  const f = await fixture("result-operation-fails-once", fallbackLineup, {}, { parallelism: 1 });
  const id = f.create().requestId;
  try {
    const created = await f.host.fetchApi("/teams", "owner", { ...f.create(), requestId: id });
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const ready = await waitFor(() => f.get(created.body.id), () => existsSync(join(f.receipts, "result-failure-ready.json")), 30000);
    const report = JSON.parse(readFileSync(join(f.receipts, "result-failure-ready.json"), "utf8")) as { cwd: string; memberId: string };
    writeFileSync(join(f.receipts, "result-failure-target.json"), JSON.stringify({ cwd: report.cwd }), { mode: 0o600 });
    writeFileSync(join(f.receipts, "result-failure-report-release"), "release", { mode: 0o600 });
    await waitFor(() => Promise.resolve(existsSync(join(f.receipts, "result-failure-started"))), Boolean, 30000);
    writeFileSync(join(f.receipts, "result-failure-release"), "fail once", { mode: 0o600 });

    const recovering = await waitFor(() => f.get(created.body.id), run =>
      run.recovery?.source.memberId === report.memberId && run.recovery.status === "planning" || run.status === "blocked", 30000);
    assert.equal(recovering.recovery?.source.code, "workspace-operation-failed", JSON.stringify(recovering));
    assert.equal(recovering.recovery?.source.reportKind, "result");
    assert.equal(recovering.recovery?.attempts, 1);
    assert.ok(recovering.events.some(event => /bounded recovery attempt/i.test(event.text)), JSON.stringify(recovering.events));
    assert.equal(git(recovering.workspace, "rev-parse", "HEAD"), recovering.headCommit,
      "a failed member-local Git operation leaves the integration head unchanged");
    assert.equal(git(recovering.workspace, "status", "--porcelain"), "",
      "automatic planning starts from a clean integration workspace");

    const finished = await f.settled(created.body.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.equal(finished.id, ready.id, "recovery continues the original durable run");
    assert.equal(finished.revision, 2);
    assert.equal(finished.recovery?.attempts, 1);
    assert.equal(finished.continuations?.[0]?.revision, 1);
    assert.equal(finished.continuations?.[0]?.headCommit, ready.headCommit);
    assert.ok(finished.continuations?.[0]?.tasks.length, "the failed revision remains in run history");
    assert.equal(finished.members.find(member => member.memberId === report.memberId)?.report?.kind, "result",
      "the worker's report stays available as evidence without being accepted as integrated work");
    assert.equal(finished.members.filter(member => member.role === "project-manager" && member.revision === 2).length, 1);
    assert.equal(readFileSync(join(f.receipts, "result-failure-fired"), "utf8"), "failed once");
  } finally {
    writeFileSync(join(f.receipts, "result-failure-report-release"), "release", { mode: 0o600 });
    writeFileSync(join(f.receipts, "result-failure-release"), "release", { mode: 0o600 });
    await f.close();
  }
});

test("automatic PM recovery stops after two attempts and retains each failed revision", { timeout: 150000 }, async () => {
  const f = await fixture("agent-blocked-twice");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const firstRecovery = await waitFor(() => f.get(created.body.id), run =>
      run.revision === 2 && run.recovery?.attempts === 1 && run.recovery.status === "planning", 60000);
    assert.equal(firstRecovery.recovery?.attempts, 1);
    assert.equal(firstRecovery.members.find(member => member.memberId === firstRecovery.recovery?.source.memberId)?.role, "implementer");
    assert.equal(firstRecovery.continuations?.length, 1, "the first failed revision remains in the same run history");
    const blocked = await f.settled(created.body.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.equal(blocked.recovery?.status, "exhausted", JSON.stringify(blocked));
    assert.equal(blocked.recovery?.attempts, 2);
    assert.equal(blocked.blockCode, "agent-blocked");
    assert.equal(blocked.members.filter(member => member.role === "project-manager").length, 3, "There is one initial PM and exactly two recovery PM attempts");
    assert.equal(blocked.continuations?.length, 2, "Both prior revisions remain available as continuation evidence");
    assert.deepEqual(blocked.continuations?.map(item => item.revision), [1, 2]);
    assert.equal(blocked.revision, 3);
    await f.host.stopApi(); await f.host.start();
    const restarted = await f.get(created.body.id);
    assert.equal(restarted.id, created.body.id);
    assert.equal(restarted.status, "blocked");
    assert.equal(restarted.recovery?.status, "exhausted");
    assert.equal(restarted.recovery?.attempts, 2, "restart must retain both consumed recovery attempts");
    assert.equal(restarted.members.filter(member => member.role === "project-manager").length, 3, "restart must not schedule an extra PM attempt");
    assert.deepEqual(restarted.continuations?.map(item => item.revision), [1, 2]);
  } finally { await f.close(); }
});

for (const action of ["pause", "cancel"] as const)
test(`an owner ${action} during the recovery stop barrier cannot be resurrected`, async () => {
  const f = schedulerFixture();
  try {
    f.run.recovery = { attempts: 1, status: "stopping", source: {
      code: "agent-blocked", memberId: f.run.members[0].memberId, revision: 1, reportKind: "blocked", reason: "Worker reported a blocker", at: new Date().toISOString(),
    } };
    f.writeTeam();
    const teams = f.openTeam();
    const request = { requestId: randomUUID(), revision: 1 };
    const result = action === "pause" ? await teams.pause(f.run.id, request) : await teams.cancel(f.run.id, request);
    assert.equal(result.status, action === "pause" ? "paused" : "cancelled");
    assert.equal(result.recovery?.status, "exhausted");
    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
    await scheduler.step(scheduler.record(f.run.id));
    await scheduler.step(scheduler.record(f.run.id));
    const settled = teams.get(f.run.id);
    assert.equal(settled.status, action === "pause" ? "paused" : "cancelled");
    assert.equal(settled.members.length, 1, "No PM recovery launches after the owner's action");
    assert.equal(settled.recovery?.status, "exhausted");
  } finally { f.close(); }
});

test("a recovery stop barrier drains every stopped sibling report one page per tick without consuming it", async () => {
  const f = schedulerFixture();
  try {
    const blockedMember = f.run.members[0]!;
    blockedMember.status = "stopped";
    blockedMember.report = { kind: "blocked", summary: "A recoverable blocker report." };
    const sibling = { ...structuredClone(blockedMember), memberId: randomUUID(), role: "implementer" as const,
      taskId: "sibling", title: "implementer: sibling", status: "stopped" as const, report: undefined };
    const queued = { ...structuredClone(sibling), memberId: randomUUID(), sessionId: randomUUID(), taskId: "queued", title: "implementer: queued",
      status: "queued" as const };
    delete queued.startedAt;
    f.run.members.push(sibling, queued);
    f.journal.append("team-report", { requestId: randomUUID(), runId: f.run.id, memberId: blockedMember.memberId,
      revision: blockedMember.revision, report: blockedMember.report });
    for (let index = 0; index < 199; index++) f.journal.append("signal", { kind: "notice", type: "fixture" });
    const siblingReport = { kind: "result", summary: "Independent work completed before the blocker." };
    f.journal.append("team-report", { requestId: randomUUID(), runId: f.run.id, memberId: sibling.memberId,
      revision: sibling.revision, report: siblingReport });
    f.journal.append("lifecycle", { status: "exited" });
    f.state.status = "exited";

    f.writeTeam();
    const teams = f.openTeam();
    const scheduler = teams as unknown as { block(stored: unknown, error: TeamError, member: typeof blockedMember): void;
      step(stored: unknown): Promise<void>; record(id: string): unknown };
    scheduler.block(scheduler.record(f.run.id), new TeamError(409, "agent-blocked", blockedMember.report.summary), blockedMember);
    await scheduler.step(scheduler.record(f.run.id));
    let stopping = teams.get(f.run.id);
    assert.equal(stopping.recovery?.status, "stopping", "The barrier remains while a final journal page is unread");
    assert.equal(stopping.members.length, 3, "No recovery PM starts while journals are being drained");
    assert.equal(stopping.members.find(member => member.memberId === sibling.memberId)?.report, undefined);
    assert.ok(stopping.members.every(member => member.status === "stopped"));

    await scheduler.step(scheduler.record(f.run.id));
    stopping = teams.get(f.run.id);
    assert.equal(stopping.recovery?.status, "stopping", "The confirmed final sequence must also be reached");
    assert.equal(stopping.members.find(member => member.memberId === sibling.memberId)?.report?.kind, "result");
    assert.equal(stopping.members.find(member => member.memberId === sibling.memberId)?.status, "stopped");
    assert.equal(stopping.members.length, 3, "A sibling report is retained as evidence and is not consumed or integrated");
    assert.equal(stopping.members.find(member => member.memberId === queued.memberId)?.status, "stopped",
      "A never-launched queued sibling is not retried as a missing session on later pages");
  } finally { f.close(); }
});

test("steering during recovery stopping supersedes recovery without adding a recovery revision", async () => {
  const f = schedulerFixture();
  try {
    const member = f.run.members[0]!;
    member.status = "stopped";
    member.report = { kind: "blocked", summary: "Retain the original blocker." };
    const source = { code: "agent-blocked", memberId: member.memberId, revision: 1, reportKind: "blocked" as const,
      reason: member.report.summary, at: new Date().toISOString() };
    f.run.recovery = { attempts: 1, status: "stopping", source };
    f.run.status = "planning";
    f.run.blockCode = "agent-blocked";
    f.run.reason = source.reason;
    f.writeTeam();
    const teams = f.openTeam();
    const steered = await teams.steer(f.run.id, { requestId: randomUUID(), revision: 1, text: "Continue with the owner's updated instruction." });
    assert.equal(steered.revision, 2);
    assert.equal(steered.recovery?.status, "exhausted");
    assert.equal(steered.recovery?.attempts, 1);
    assert.deepEqual(steered.recovery?.source, source, "Steering retains the original recovery evidence");

    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; startAutomaticRecovery(stored: unknown, trackingReady: boolean): Promise<boolean>;
      record(id: string): unknown };
    await scheduler.step(scheduler.record(f.run.id));
    let settled = teams.get(f.run.id);
    assert.equal(settled.revision, 2);
    assert.equal(settled.recovery?.status, "exhausted");
    assert.equal(settled.members[0].status, "stopped");
    assert.equal(await scheduler.startAutomaticRecovery(scheduler.record(f.run.id), true), false,
      "The exhausted automatic-recovery intent cannot launch an extra PM");
    settled = teams.get(f.run.id);
    assert.equal(settled.revision, 2, "The old recovery intent does not create another revision");
    assert.equal(settled.members.length, 1);
    assert.equal(settled.recovery?.attempts, 1);
    assert.deepEqual(settled.recovery?.source, source);
  } finally { f.close(); }
});

test("a legacy standalone blocked report enters guarded recovery after restart", () => {
  const f = schedulerFixture();
  try {
    const member = f.run.members[0];
    member.status = "stopped";
    member.report = { kind: "blocked", summary: "A recoverable worker report from the previous host." };
    f.run.status = "blocked";
    f.run.blockCode = "agent-blocked";
    f.run.reason = member.report.summary;
    f.writeTeam();
    const teams = f.openTeam();
    const recovered = teams.get(f.run.id);
    assert.equal(recovered.status, "planning");
    assert.equal(recovered.recovery?.status, "stopping");
    assert.equal(recovered.recovery?.attempts, 1);
    assert.equal(recovered.recovery?.source.memberId, member.memberId);
    assert.equal(recovered.continuable, false, "Parent-owned Continue remains separate from automatic recovery");
  } finally { f.close(); }
});

test("legacy blocked parent runs are never auto-unpaused by child recovery migration", () => {
  const f = schedulerFixture();
  try {
    const member = f.run.members[0];
    member.status = "stopped";
    member.report = { kind: "blocked", summary: "A recoverable worker report from the previous host." };
    f.run.missionId = randomUUID();
    f.run.status = "blocked";
    f.run.blockCode = "agent-blocked";
    f.run.reason = member.report.summary;
    f.writeTeam();
    const teams = f.openTeam();
    const retained = teams.get(f.run.id);
    assert.equal(retained.status, "blocked");
    assert.equal(retained.recovery, undefined);
  } finally { f.close(); }
});

test("a standalone PM may report evidence-backed no-change without declaring a goal complete", { timeout: 120000 }, async () => {
  const f = await fixture("no-change");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const run = await waitFor(() => f.get(created.body.id), current => current.status === "no-change", 30000);
    assert.equal(run.status, "no-change", JSON.stringify(run));
    assert.equal(run.goal, undefined);
    assert.deepEqual(run.noChange?.evidence, [{ source: "Current implementation", observation: "The accepted behavior is already implemented and the required check covers it." }]);
    assert.equal(run.tasks.length, 0);
    assert.equal(run.members.length, 1);
    assert.equal(run.members[0].role, "project-manager");
    assert.equal(run.members[0].report?.kind, "no-change");
    assert.equal(git(run.workspace, "rev-parse", "HEAD"), run.headCommit);
    assert.equal(git(run.workspace, "status", "--porcelain"), "");
  } finally { await f.close(); }
});

test("legacy team records without a saved root retain their workspace and branch", { timeout: 120000 }, async () => {
  const f = await fixture("success");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    const finished = await f.settled(created.body.id);
    await f.host.stopApi();
    const file = join(f.host.config.stateDir, "teams", `${finished.id}.sealed`);
    const key = readFileSync(f.host.config.keyFile);
    const stored = unseal<any>(key, `team:${finished.id}`, readFileSync(file, "utf8"));
    const legacyDirectory = join(f.host.config.teams!.workspaceDir, finished.id);
    renameSync(dirname(finished.workspace), legacyDirectory);
    stored.run.workspace = join(legacyDirectory, "integration");
    stored.run.branch = `infinite/team-${finished.id}`;
    delete stored.root;
    writeSealed(file, key, `team:${finished.id}`, stored);
    await f.host.start();
    const restored = await f.get(finished.id);
    assert.equal(restored.workspace, join(legacyDirectory, "integration"));
    assert.equal(restored.branch, `infinite/team-${finished.id}`);
    assert.equal(restored.status, "ready-for-review");
  } finally { await f.close(); }
});

test("team bundle route requires an owner CLI and a recorded result", { timeout: 120000 }, async () => {
  const f = await fixture("success");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    const finished = await f.settled(created.body.id);
    const endpoint = `/teams/${finished.id}/bundle`;
    for (const role of ["viewer", "controller"] as const)
      assert.equal((await f.host.fetchApi(endpoint, role)).status, 403);
    const login = await f.host.fetchApi("/login", null, { token: f.host.tokens.owner }, { Origin: f.host.config.origin });
    assert.equal(login.status, 200);
    const browser = { Cookie: login.headers.get("set-cookie")!.split(";")[0], Origin: f.host.config.origin };
    assert.equal((await f.host.fetchApi(endpoint, null, undefined, browser)).status, 403);

    await f.host.stopApi();
    const file = join(f.host.config.stateDir, "teams", `${finished.id}.sealed`);
    const key = readFileSync(f.host.config.keyFile);
    const stored = unseal<any>(key, `team:${finished.id}`, readFileSync(file, "utf8"));
    delete stored.run.headCommit;
    writeSealed(file, key, `team:${finished.id}`, stored);
    await f.host.start();
    const noResult = await f.host.fetchApi(endpoint);
    assert.equal(noResult.status, 409);
    assert.equal(noResult.body.code, "team-no-result");
  } finally { await f.close(); }
});

test("an opted-in blank project accepts coordinator checks and reaches review only after verifying the implemented invariant", { timeout: 120000 }, async () => {
  const f = await fixture("bootstrap");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const finished = await f.settled(created.body.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.ok(finished.checks.some(check => check.phase === "setup" && check.status === "passed" && check.output.includes("Bootstrap setup completed")));
    assert.ok(finished.checks.some(check => check.status === "passed" && check.phase !== "setup"));
    assert.equal(readFileSync(join(finished.workspace, "a.txt"), "utf8"), readFileSync(join(finished.workspace, "b.txt"), "utf8"));
  } finally { await f.close(); }
});

test("an opted-in blank project must receive checks before any implementer launches", { timeout: 60000 }, async () => {
  const f = await fixture("bootstrap-missing");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const blocked = await f.settled(created.body.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.match(blocked.reason ?? "", /verification|check/i);
    assert.equal(blocked.tasks.length, 0);
    assert.deepEqual(blocked.members.map(member => member.role), ["project-manager"]);
  } finally { await f.close(); }
});

test("a project manager corrects an unauthorized verification report and uses configured checks", { timeout: 120000 }, async () => {
  const f = await fixture("bootstrap-override");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const finished = await f.settled(created.body.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.equal(finished.verification, undefined, "the project manager cannot replace or establish verification");
    assert.ok(finished.tasks.every(task => task.status === "integrated"));
    assert.equal(finished.checks.length, 1);
    assert.equal(finished.checks[0].status, "passed");
    assert.ok(finished.checks[0].command.args.includes("check.mjs"), "the configured project check ran after integration");
    const manager = finished.members.find(member => member.role === "project-manager");
    assert.ok(manager);
    assert.match(readFileSync(join(f.receipts, `${manager.memberId}.rejection.txt`), "utf8"), /Plan rejected: .*configured checks\. Remove verification and submit a corrected plan/i);
  } finally { await f.close(); }
});

test("an unauthorized plan gets one correction per run revision before blocking", () => {
  const f = schedulerFixture();
  try {
    f.writeTeam();
    const service = f.openTeam() as unknown as {
      records: Map<string, { run: TeamRun; [key: string]: unknown }>;
      consume(stored: { run: TeamRun; [key: string]: unknown }, member: any): void;
      prepareMember(stored: unknown, role: string, task: unknown, feedback: string): void;
    };
    const stored = service.records.get(f.run.id)!;
    let corrections = 0;
    service.prepareMember = (_stored, role, _task, feedback) => {
      assert.equal(role, "project-manager");
      assert.match(feedback, /Remove verification and submit a corrected plan/);
      assert.match(feedback, /Earlier planning question: Which API\?\nUser answered: The public one/, "answered planning decisions reach the corrected plan");
      assert.doesNotMatch(feedback, /Unanswered question/);
      corrections++;
    };
    const managerId = stored.run.members[0].memberId;
    stored.run.decisions = [
      { id: randomUUID(), memberId: managerId, revision: f.run.revision, question: "Which API?", options: ["The public one", "The private one"], createdAt: new Date().toISOString(), answer: "The public one", answeredAt: new Date().toISOString() },
      { id: randomUUID(), memberId: managerId, revision: f.run.revision, question: "Unanswered question", options: ["Yes", "No"], createdAt: new Date().toISOString() },
    ];
    const report = { kind: "plan", summary: "Plan with unauthorized verification", tasks: [
      { id: "task-a", title: "Create the example file", instructions: "Create example.txt", paths: ["example.txt"], dependsOn: [] },
    ], verification: { checks: [{ command: "npm", args: ["run", "check"] }] } };
    const first = { ...stored.run.members[0], memberId: randomUUID(), report };
    service.consume(stored, first);
    assert.equal(corrections, 1);
    const afterCorrection = f.readRecord<{ run: TeamRun }>("team", f.run.id);
    assert.deepEqual((afterCorrection.run as any).verificationCorrections, [f.run.revision]);

    const second = { ...first, memberId: randomUUID(), sessionId: randomUUID() };
    service.consume(stored, second);
    assert.equal(corrections, 1, "the same revision cannot request another project-manager correction");
    const blocked = f.readRecord<{ run: TeamRun }>("team", f.run.id);
    assert.equal(blocked.run.status, "blocked");
    assert.equal(blocked.run.reason, "A plan cannot replace the project's configured checks.");
    assert.deepEqual((blocked.run as any).verificationCorrections, [f.run.revision]);
  } finally { f.close(); }
});

test("failed coordinator checks stay blocked after the bounded repair attempts", { timeout: 120000 }, async () => {
  const f = await fixture("bootstrap-fail");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const blocked = await f.settled(created.body.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.equal(blocked.review, undefined);
    assert.ok(blocked.checks.some(check => check.status === "failed" && check.exitCode === 17));
    assert.ok(blocked.members.filter(member => member.role === "integrator").length <= 2);
  } finally { await f.close(); }
});

test("accepted coordinator verification survives restart and a later plan that omits it", { timeout: 120000 }, async () => {
  const f = await fixture("bootstrap-replan");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const waiting = await waitFor(() => f.get(created.body.id), run => run.status === "needs-input" && run.decisions.length === 1, 30000);
    const accepted = waiting.verification;
    assert.ok(accepted?.checks?.length);
    await f.host.stopApi(); await f.host.start();
    const recovered = await f.get(waiting.id);
    assert.deepEqual(recovered.verification, accepted);
    const steer = { requestId: randomUUID(), revision: recovered.revision, text: "Keep the original acceptance criteria." };
    let replanned = await f.host.fetchApi(`/teams/${waiting.id}/steer`, "controller", steer);
    for (let attempt = 0; attempt < 40 && replanned.status === 409 && replanned.body.code === "team-operation-running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      replanned = await f.host.fetchApi(`/teams/${waiting.id}/steer`, "controller", steer);
    }
    assert.equal(replanned.status, 200, JSON.stringify(replanned.body));
    const finished = await f.settled(waiting.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    assert.deepEqual(finished.verification, accepted);
    assert.ok(finished.checks.some(check => check.status === "passed"));
  } finally { await f.close(); }
});

test("a replanned coordinator cannot change accepted verification commands", { timeout: 120000 }, async () => {
  const f = await fixture("bootstrap-change");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const waiting = await waitFor(() => f.get(created.body.id), run => run.status === "needs-input" && run.decisions.length === 1, 30000);
    const accepted = waiting.verification;
    assert.ok(accepted?.checks?.length);
    await f.host.stopApi(); await f.host.start();
    const recovered = await f.get(waiting.id);
    const steer = { requestId: randomUUID(), revision: recovered.revision, text: "Replan without changing accepted checks." };
    let replanned = await f.host.fetchApi(`/teams/${waiting.id}/steer`, "controller", steer);
    for (let attempt = 0; attempt < 40 && replanned.status === 409 && replanned.body.code === "team-operation-running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      replanned = await f.host.fetchApi(`/teams/${waiting.id}/steer`, "controller", steer);
    }
    assert.equal(replanned.status, 200, JSON.stringify(replanned.body));
    const blocked = await f.settled(waiting.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    assert.match(blocked.reason ?? "", /verification.*(changed|different)|commands/i);
    assert.deepEqual(blocked.verification, accepted);
    assert.equal(blocked.members.some(member => member.revision === blocked.revision && member.role === "implementer"), false);
  } finally { await f.close(); }
});
