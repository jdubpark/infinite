import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { startHost, waitFor } from "./helpers.js";
import type { TeamLineup } from "../packages/host/src/team-types.js";
import { startLinearServer } from "./fixtures/linear-server.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { LinearService } from "../packages/host/src/linear.js";
import { fixture } from "./team-fixture.js";
import type { Config } from "../packages/host/src/types.js";
import type { TeamRun } from "../packages/host/src/team-types.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const lineup: TeamLineup = {
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  implementers: [{ id: "light", label: "Light worker", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" }],
  escalations: [{ id: "strong", label: "Strong worker", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" }],
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
};

function startProjectLinearServer() {
  const apiKey = randomBytes(32).toString("hex"), teamId = randomUUID(), projectId = randomUUID();
  const issues = new Map<string, any>(), comments = new Map<string, any>(), calls: { operation: string; variables: any }[] = [];
  let clock = Date.now();
  const updatedAt = () => new Date(++clock).toISOString();
  const seedIssue = (input: { id: string; title: string; description: string; parentId?: string; projectId?: string }) => {
    const identifier = `TEST-${issues.size + 1}`;
    const issue = { id: input.id, identifier, url: `https://linear.app/example/issue/${identifier}`, title: input.title,
      description: input.description, updatedAt: updatedAt(), archivedAt: null, team: { id: teamId },
      project: input.projectId ? { id: input.projectId } : null, parent: input.parentId ? { id: input.parentId } : null,
      state: { id: randomUUID(), name: "Todo", type: "unstarted" } };
    issues.set(issue.id, issue); return issue;
  };
  const server = createServer(async (request, response) => {
    const reply = (status: number, data: unknown) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    if (request.method !== "POST" || request.url !== "/graphql" || request.headers.authorization !== apiKey) { reply(404, {}); return; }
    try {
      let body = ""; for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body), operation = parsed.operationName, variables = parsed.variables ?? {};
      calls.push({ operation, variables });
      let data: unknown;
      switch (operation) {
        case "InfiniteLinearIssue":
          data = { issue: issues.get(variables.id) ?? [...issues.values()].find(issue => issue.identifier === variables.id) ?? null }; break;
        case "InfiniteLinearIssues": {
          const ids = variables.filter?.id?.in;
          if (!Array.isArray(ids)) throw new Error("Issue reconciliation requires IDs");
          data = { issues: { nodes: ids.flatMap((id: string) => issues.has(id) ? [issues.get(id)] : []), pageInfo: { hasNextPage: false, endCursor: null } } }; break;
        }
        case "InfiniteLinearIssueCreate": {
          const input = variables.input;
          if (!input?.id || input.teamId !== teamId || input.projectId !== projectId) throw new Error("Issue creation omitted the configured project");
          if (issues.has(input.id)) throw new Error("Issue ID already exists");
          const issue = seedIssue({ id: input.id, title: input.title, description: input.description, parentId: input.parentId, projectId: input.projectId });
          data = { issueCreate: { success: true, issue } }; break;
        }
        case "InfiniteLinearComment": {
          const id = variables.filter?.id?.eq; data = { comments: { nodes: comments.has(id) ? [comments.get(id)] : [] } }; break;
        }
        case "InfiniteLinearCommentCreate": {
          const input = variables.input;
          if (!input?.id || !issues.has(input.issueId)) throw new Error("Comment creation has no known issue");
          const comment = { id: input.id, body: input.body, issue: { id: input.issueId } }; comments.set(comment.id, comment);
          data = { commentCreate: { success: true, comment } }; break;
        }
        default: throw new Error(`Unexpected GraphQL operation: ${operation}`);
      }
      reply(200, { data });
    } catch (error) { reply(200, { errors: [{ message: error instanceof Error ? error.message : "Invalid request" }] }); }
  });
  const listening = new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return listening.then(() => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Linear fixture needs a TCP address");
    return { apiKey, teamId, projectId, endpoint: `http://127.0.0.1:${address.port}/graphql`, issues, calls, seedIssue,
      async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); } };
  });
}

test("runs created before a project is mapped stay unlinked through restart, list, and get", { timeout: 90000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-history-"));
  const source = join(root, "source"), receipts = join(root, "receipts");
  mkdirSync(join(source, "features"), { recursive: true }); mkdirSync(receipts, { mode: 0o700 });
  writeFileSync(join(source, "features/progress.json"), '{"completed":0}\n');
  writeFileSync(join(source, "check.mjs"), 'import assert from "node:assert/strict";\nassert.ok(true);\n');
  git(source, "init", "--initial-branch=main"); git(source, "add", "features", "check.mjs");
  git(source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Initial fixture");
  const apiKeyFile = join(root, "linear-key"); writeFileSync(apiKeyFile, linear.apiKey, { mode: 0o600 });
  const host = await startHost({ agents: {
    claude: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "claude"] },
    codex: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "codex"] },
  }, config: {
    teams: { workspaceDir: join(root, "teams"), lineup },
    projects: [{ id: "rehearsal", name: "Rehearsal", path: source, team: { checks: [{ command: process.execPath, args: ["check.mjs"] }] } }],
  } });
  try {
    const goalId = randomUUID();
    const created = await host.fetchApi("/goals", "owner", { requestId: goalId, projectId: "rehearsal", title: "Review progress", objective: "Review the progress fixture", successCriteria: "Record whether more work is justified", allowedPaths: ["features"], maxMinutes: 5 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitFor(async () => {
      const response = await host.fetchApi(`/goals/${goalId}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    }, value => Boolean(value.activeTeamId), 30000);
    const teamList = await host.fetchApi("/teams");
    assert.equal(teamList.status, 200);
    assert.ok(teamList.body.teams.some((run: { goal?: { id: string } }) => run.goal?.id === goalId), "The goal must have an actual feature run to exercise team tracking");

    host.config.linear = { apiKeyFile, endpoint: linear.endpoint };
    host.config.projects[0].linear = { teamId: linear.teamId };
    writeFileSync(join(host.root, "config.json"), JSON.stringify(host.config));
    await host.stopApi(); await host.start();

    const listedGoals = await host.fetchApi("/goals");
    assert.equal(listedGoals.status, 200);
    const listedGoal = listedGoals.body.goals.find((goal: { id: string }) => goal.id === goalId);
    assert.ok(listedGoal);
    assert.equal(listedGoal.linear, undefined);
    const fetchedGoal = await host.fetchApi(`/goals/${goalId}`);
    assert.equal(fetchedGoal.status, 200);
    assert.equal(fetchedGoal.body.linear, undefined);
    const listedTeams = await host.fetchApi("/teams");
    assert.equal(listedTeams.status, 200);
    const historicalTeam = listedTeams.body.teams.find((run: { goal?: { id: string } }) => run.goal?.id === goalId);
    assert.ok(historicalTeam);
    assert.equal(historicalTeam.linear, undefined);
    const fetchedTeam = await host.fetchApi(`/teams/${historicalTeam.id}`);
    assert.equal(fetchedTeam.status, 200);
    assert.equal(fetchedTeam.body.linear, undefined);
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.deepEqual([...linear.issues.keys()], [], "Enabling a mapping must not create issues for historical goal or team records");

    const newGoalId = randomUUID();
    const mappedCreate = await host.fetchApi("/goals", "owner", { requestId: newGoalId, projectId: "rehearsal", title: "Review a new progress change", objective: "Review a newly approved progress change", successCriteria: "Record whether work is justified", allowedPaths: ["features"], maxMinutes: 5 });
    assert.equal(mappedCreate.status, 200, JSON.stringify(mappedCreate.body));
    await waitFor(async () => linear.issues.has(newGoalId), Boolean, 15000);
  } finally {
    await host.stop(); await linear.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("new goal and child issues use the configured Linear project and reject mismatched existing issues", { timeout: 90000 }, async () => {
  const linear = await startProjectLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-project-"));
  const source = join(root, "source"), receipts = join(root, "receipts");
  mkdirSync(join(source, "features"), { recursive: true }); mkdirSync(receipts, { mode: 0o700 });
  writeFileSync(join(source, "features/progress.json"), '{"completed":0}\n');
  writeFileSync(join(source, "check.mjs"), 'import assert from "node:assert/strict";\nassert.ok(true);\n');
  git(source, "init", "--initial-branch=main"); git(source, "add", "features", "check.mjs");
  git(source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Initial fixture");
  const apiKeyFile = join(root, "linear-key"); writeFileSync(apiKeyFile, linear.apiKey, { mode: 0o600 });
  const host = await startHost({ agents: {
    claude: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "claude"] },
    codex: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "codex"] },
  }, config: {
    teams: { workspaceDir: join(root, "teams"), lineup },
    linear: { apiKeyFile, endpoint: linear.endpoint },
    projects: [{ id: "rehearsal", name: "Rehearsal", path: source,
      team: { checks: [{ command: process.execPath, args: ["check.mjs"] }] },
      linear: { teamId: linear.teamId, projectId: linear.projectId } }],
  } });
  try {
    const goalId = randomUUID();
    const created = await host.fetchApi("/goals", "owner", { requestId: goalId, projectId: "rehearsal", title: "Review progress", objective: "Review the progress fixture", successCriteria: "Record whether more work is justified", allowedPaths: ["features"], maxMinutes: 5 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const pipeline = await waitFor(async () => ({ issues: [...linear.issues.values()], goal: (await host.fetchApi(`/goals/${goalId}`)).body,
      teams: (await host.fetchApi("/teams")).body.teams }), value => value.issues.length >= 2, 30000);
    const goalIssue = linear.issues.get(goalId)!;
    const childIssue = pipeline.issues.find(issue => issue.parent?.id === goalId);
    assert.ok(childIssue, "A goal must create a linked feature issue");
    assert.equal(goalIssue.project.id, linear.projectId);
    assert.equal(childIssue.project.id, linear.projectId);
    const creates = linear.calls.filter(call => call.operation === "InfiniteLinearIssueCreate");
    assert.equal(creates.length, 2);
    assert.ok(creates.every(call => call.variables.input.projectId === linear.projectId), "Both issueCreate payloads must include the configured project ID");

    const otherProject = randomUUID();
    const mismatch = linear.seedIssue({ id: randomUUID(), title: "Existing issue", description: "Existing approved scope", projectId: otherProject });
    const mismatchGoal = await host.fetchApi("/goals", "owner", { requestId: randomUUID(), projectId: "rehearsal", linearIssueId: mismatch.id,
      title: "Review another task", objective: "Review the existing linked issue", successCriteria: "Use its approved scope", allowedPaths: ["features"], maxMinutes: 5 });
    assert.equal(mismatchGoal.status, 200, JSON.stringify(mismatchGoal.body));
    const blocked = await waitFor(async () => (await host.fetchApi(`/goals/${mismatchGoal.body.id}`)).body,
      goal => goal.linear?.status === "blocked", 15000);
    assert.match(blocked.linear.reason, /different team, project, or parent/);
    assert.equal(linear.calls.filter(call => call.operation === "InfiniteLinearIssueCreate" && call.variables.input.id === mismatchGoal.body.id).length, 0,
      "A mismatched existing issue must block rather than create a replacement");

    const unassigned = linear.seedIssue({ id: randomUUID(), title: "Unassigned issue", description: "Existing approved scope" });
    const unassignedGoal = await host.fetchApi("/goals", "owner", { requestId: randomUUID(), projectId: "rehearsal", linearIssueId: unassigned.id,
      title: "Review an unassigned issue", objective: "Review the existing unassigned issue", successCriteria: "Use its approved scope", allowedPaths: ["features"], maxMinutes: 5 });
    assert.equal(unassignedGoal.status, 200, JSON.stringify(unassignedGoal.body));
    const unassignedBlocked = await waitFor(async () => (await host.fetchApi(`/goals/${unassignedGoal.body.id}`)).body,
      goal => goal.linear?.status === "blocked", 15000);
    assert.match(unassignedBlocked.linear.reason, /different team, project, or parent/);
  } finally {
    await host.stop(); await linear.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("goal and feature comments begin with the configured report name", { timeout: 90000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-name-"));
  const source = join(root, "source"), receipts = join(root, "receipts");
  mkdirSync(join(source, "features"), { recursive: true }); mkdirSync(receipts, { mode: 0o700 });
  writeFileSync(join(source, "features/progress.json"), '{"completed":0}\n');
  writeFileSync(join(source, "check.mjs"), 'import assert from "node:assert/strict";\nassert.ok(true);\n');
  git(source, "init", "--initial-branch=main"); git(source, "add", "features", "check.mjs");
  git(source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Initial fixture");
  const apiKeyFile = join(root, "linear-key"); writeFileSync(apiKeyFile, linear.apiKey, { mode: 0o600 });
  const host = await startHost({ agents: {
    claude: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "claude"] },
    codex: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "codex"] },
  }, config: {
    teams: { workspaceDir: join(root, "teams"), lineup },
    linear: { apiKeyFile, endpoint: linear.endpoint, reportName: "Northwind" },
    projects: [{ id: "rehearsal", name: "Rehearsal", path: source,
      team: { checks: [{ command: process.execPath, args: ["check.mjs"] }] },
      linear: { teamId: linear.teamId } }],
  } });
  try {
    const created = await host.fetchApi("/goals", "owner", { requestId: randomUUID(), projectId: "rehearsal", title: "Review progress", objective: "Review the progress fixture", successCriteria: "Record whether more work is justified", allowedPaths: ["features"], maxMinutes: 5 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitFor(async () => [...linear.comments.values()].map(item => item.body), bodies => bodies.some(body => body.startsWith("Northwind goal execution\n")) && bodies.some(body => body.startsWith("Northwind feature execution\n")), 60000);
    assert.ok([...linear.comments.values()].every(item => !/^Infinite (goal|feature) execution/.test(item.body)));
  } finally {
    await host.stop(); await linear.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("a status comment already sent under the default name is not posted again after the name is set", { timeout: 90000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-name-"));
  const source = join(root, "source"), receipts = join(root, "receipts");
  mkdirSync(join(source, "features"), { recursive: true }); mkdirSync(receipts, { mode: 0o700 });
  writeFileSync(join(source, "features/progress.json"), '{"completed":0}\n');
  writeFileSync(join(source, "check.mjs"), 'import assert from "node:assert/strict";\nassert.ok(true);\n');
  git(source, "init", "--initial-branch=main"); git(source, "add", "features", "check.mjs");
  git(source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Initial fixture");
  const apiKeyFile = join(root, "linear-key"); writeFileSync(apiKeyFile, linear.apiKey, { mode: 0o600 });
  const host = await startHost({ agents: {
    claude: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "claude"] },
    codex: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "codex"] },
  }, config: {
    teams: { workspaceDir: join(root, "teams"), lineup },
    linear: { apiKeyFile, endpoint: linear.endpoint },
    projects: [{ id: "rehearsal", name: "Rehearsal", path: source,
      team: { checks: [{ command: process.execPath, args: ["check.mjs"] }] },
      linear: { teamId: linear.teamId } }],
  } });
  try {
    const created = await host.fetchApi("/goals", "owner", { requestId: randomUUID(), projectId: "rehearsal", title: "Review progress", objective: "Review the progress fixture", successCriteria: "Record whether more work is justified", allowedPaths: ["features"], maxMinutes: 5 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitFor(async () => [...linear.comments.values()].filter(item => item.body.startsWith("Infinite goal execution\n")), list => list.length > 0, 60000);
    await host.stopApi();
    host.config.linear = { apiKeyFile, endpoint: linear.endpoint, reportName: "Northwind" };
    writeFileSync(join(host.root, "config.json"), JSON.stringify(host.config));
    await host.start();
    await waitFor(async () => (await host.fetchApi("/goals")).body, body => body.goals.length > 0, 15000);
    await new Promise(resolve => setTimeout(resolve, 3000));
    const all = [...linear.comments.values()].map(item => item.body);
    assert.ok(all.some(body => body.startsWith("Infinite goal execution\n")), "The goal comment was sent under the default name");
    assert.ok(!all.some(body => body.startsWith("Northwind goal execution\n")), "The renamed host does not post the same goal status again");
  } finally {
    await host.stop(); await linear.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("legacy tracking baselines survive restart while changed requirements still block", { timeout: 90000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-baseline-"));
  const source = join(root, "source"), receipts = join(root, "receipts");
  mkdirSync(join(source, "features"), { recursive: true }); mkdirSync(receipts, { mode: 0o700 });
  writeFileSync(join(source, "features/progress.json"), '{"completed":0}\n');
  writeFileSync(join(source, "check.mjs"), 'import assert from "node:assert/strict";\nassert.ok(true);\n');
  git(source, "init", "--initial-branch=main"); git(source, "add", "features", "check.mjs");
  git(source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Initial fixture");
  const apiKeyFile = join(root, "linear-key"); writeFileSync(apiKeyFile, linear.apiKey, { mode: 0o600 });
  const host = await startHost({ agents: {
    claude: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "claude"] },
    codex: { command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "no-change", receipts, "codex"] },
  }, config: {
    teams: { workspaceDir: join(root, "teams"), lineup }, linear: { apiKeyFile, endpoint: linear.endpoint },
    projects: [{ id: "rehearsal", name: "Rehearsal", path: source, team: { checks: [{ command: process.execPath, args: ["check.mjs"] }] }, linear: { teamId: linear.teamId } }],
  } });
  try {
    const goalId = randomUUID();
    const created = await host.fetchApi("/goals", "owner", { requestId: goalId, projectId: "rehearsal", title: "Review progress", objective: "Review the progress fixture", successCriteria: "Record whether more work is justified", allowedPaths: ["features"], maxMinutes: 5 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitFor(async () => (await host.fetchApi(`/goals/${goalId}`)).body,
      goal => goal.linear?.status === "synced" && goal.linear?.issue?.id === goalId, 15000);
    const issue = linear.issues.get(goalId)!;
    const canonical = (value: string | null) => (value ?? "").replace(/\r\n/g, "\n").trim();
    const oldBaseline = createHash("sha256").update(JSON.stringify({ title: issue.title, description: canonical(issue.description), teamId: issue.team.id, parentId: issue.parent?.id ?? null })).digest("hex");
    await host.stopApi();
    const recordPath = join(host.config.stateDir, "linear", `goal-${goalId}.sealed`), key = readFileSync(host.config.keyFile);
    const recordKey = `linear:goal:${goalId}`;
    const stored = unseal<{ baseline?: string } & Record<string, unknown>>(key, recordKey, readFileSync(recordPath, "utf8"));
    stored.baseline = oldBaseline;
    writeSealed(recordPath, key, recordKey, stored);

    await host.start();
    const unchanged = await waitFor(async () => (await host.fetchApi(`/goals/${goalId}`)).body,
      goal => goal.linear?.status === "synced", 15000);
    assert.equal(unchanged.linear.issue.id, goalId, "A pre-project baseline must remain valid when the issue is unchanged");

    await host.stopApi();
    linear.editIssue(goalId, { description: `${issue.description}\nChanged approved scope` });
    await host.start();
    const changed = await waitFor(async () => (await host.fetchApi(`/goals/${goalId}`)).body,
      goal => goal.linear?.status === "blocked", 15000);
    assert.match(changed.linear.reason, /requirements or parent changed/);
  } finally {
    await host.stop(); await linear.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("team objectives with bare URLs sync on create and lost-response reconciliation", { timeout: 45000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-url-"));
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "url", name: "URL", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  const service = new LinearService(config, randomBytes(32));
  const run = (objective: string) => ({ id: randomUUID(), projectId: "url", title: "Review example", objective, status: "implementing",
    revision: 1, members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun);
  try {
    service.start();
    const direct = run("Review https://example.com/example\n- First requirement\n  - Nested requirement\n");
    service.updateTeam(direct, true);
    const directStatus = await waitFor(async () => service.getTeam(direct.id)?.status, status => status === "synced" || status === "blocked", 15000);
    assert.equal(directStatus, "synced");
    const directIssueId = service.getTeam(direct.id)!.issue!.id;
    const directIssue = linear.issues.get(directIssueId)!;
    assert.match(directIssue.description, /\[https:\/\/example\.com\/example\]\(<https:\/\/example\.com\/example>\)/);
    assert.match(directIssue.description, /\* First requirement\n  \* Nested requirement$/);
    assert.ok(!directIssue.description.endsWith("\n"), "Linear drops the trailing newline on create");

    linear.editIssue(directIssueId, { description: `${directIssue.description}\nChanged approved scope` });
    service.updateTeam({ ...direct, members: [{ memberId: "refresh", status: "queued" }] } as unknown as TeamRun, true);
    const editedStatus = await waitFor(async () => service.getTeam(direct.id)?.status,
      status => status === "synced" || status === "blocked", 15000);
    assert.equal(editedStatus, "blocked");
    assert.match(service.getTeam(direct.id)!.reason!, /requirements or parent changed/);

    linear.dropNextResponse("InfiniteLinearIssueCreate");
    const recovered = run("Review https://example.com/example/recovered\n- Recovered requirement\n");
    service.updateTeam(recovered, true);
    await waitFor(async () => linear.lostResponses.length, count => count === 1, 15000);
    linear.restore();
    const recoveredStatus = await waitFor(async () => service.getTeam(recovered.id)?.status,
      status => status === "synced" || status === "blocked", 20000);
    assert.equal(recoveredStatus, "synced");
    assert.equal(linear.lostResponses[0].id, service.getTeam(recovered.id)!.issue!.id);
    const recoveredIssue = linear.issues.get(service.getTeam(recovered.id)!.issue!.id)!;
    assert.match(recoveredIssue.description, /\[https:\/\/example\.com\/example\/recovered\]\(<https:\/\/example\.com\/example\/recovered>\)/);
    assert.match(recoveredIssue.description, /\* Recovered requirement$/);
    assert.ok(!recoveredIssue.description.endsWith("\n"), "Linear drops the trailing newline on recovered create");

    for (const [index, [before, after]] of [["```diff\n- allowRemote = true\n```", "```diff\n+ allowRemote = true\n```"], ["Match `a\\.b` only", "Match `a.b` only"]].entries()) {
      linear.dropNextResponse("InfiniteLinearIssueCreate");
      const edited = run(`Review the code change\n${before}`);
      service.updateTeam(edited, true);
      await waitFor(async () => linear.lostResponses.length, count => count === index + 2, 15000);
      linear.editIssue(linear.lostResponses[index + 1].id, { description: `Review the code change\n${after}` });
      linear.restore();
      const editedStatus = await waitFor(async () => service.getTeam(edited.id)?.status, status => status === "synced" || status === "blocked", 20000);
      assert.equal(editedStatus, "blocked", `A code edit must not reconcile: ${after}`);
      assert.match(service.getTeam(edited.id)!.reason!, /no longer matches the saved requirements/);
    }
    assert.deepEqual(linear.violations, []);
  } finally { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});

test("mission child questions and blockers stay with the coordinator; coordinator answers retain provenance", { timeout: 45000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-mission-"));
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "mission", name: "Mission", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  const service = new LinearService(config, randomBytes(32));
  const child = { id: randomUUID(), projectId: "mission", missionId: randomUUID(), title: "Child", objective: "Implement a bounded task", status: "implementing",
    revision: 1, members: [], checks: [], steering: [], decisions: [{ id: "decision", revision: 1, question: "Which path?", options: [], memberId: "member", createdAt: new Date().toISOString(), answer: "Use the existing path", answeredBy: "coordinator" }] } as unknown as TeamRun;
  try {
    service.start();
    service.updateTeam(child, true);
    await waitFor(async () => service.getTeam(child.id)?.status, status => status === "synced", 15000);
    const childIssue = service.getTeam(child.id)!.issue!.id;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal([...linear.comments.values()].some(comment => comment.issue.id === childIssue), false);
    child.status = "blocked"; child.reason = "Waiting for the mission coordinator.";
    service.updateTeam(child, true, false);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal([...linear.comments.values()].some(comment => comment.issue.id === childIssue), false);
    assert.equal(linear.issueLabels.has(childIssue), false);

    const ordinary = { ...child, id: randomUUID(), missionId: undefined, status: "implementing", reason: undefined } as unknown as TeamRun;
    service.updateTeam(ordinary, true);
    await waitFor(async () => service.getTeam(ordinary.id)?.status, status => status === "synced", 15000);
    ordinary.decisions = child.decisions;
    service.updateTeam(ordinary, true);
    const answer = await waitFor(async () => [...linear.comments.values()].find(comment => comment.issue.id === service.getTeam(ordinary.id)!.issue!.id && comment.body.includes("Coordinator answer")), Boolean, 15000);
    assert.match(answer!.body, /Coordinator answer for feature revision 1/);
    assert.doesNotMatch(answer!.body, /User answer/);
    assert.deepEqual(linear.violations, []);
  } finally { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});

test("created team issues follow guarded run title changes", { timeout: 45000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-retitle-"));
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "retitle", name: "Retitle", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  const service = new LinearService(config, randomBytes(32));
  const makeRun = (title: string) => ({ id: randomUUID(), projectId: "retitle", title, objective: "Review the requested change", status: "implementing",
    revision: 1, members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun);
  try {
    const synced = makeRun("Request title");
    service.updateTeam(synced, true);
    service.start();
    assert.equal(await waitFor(() => service.getTeam(synced.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");
    const issueId = service.getTeam(synced.id)!.issue!.id;
    service.updateTeam({ ...synced, title: "Model title" }, true);
    const renamed = await waitFor(() => service.getTeam(synced.id), value => value?.status === "synced" && value.issue?.title === "Model title", 15000);
    assert.equal(linear.issues.get(issueId)!.title, "Model title");
    assert.ok(linear.calls.some(call => call.operation === "InfiniteLinearIssueUpdate" && call.variables.input.title === "Model title"));
    assert.equal(renamed.status, "synced");

    const conflicted = makeRun("Second request title");
    service.updateTeam(conflicted, true);
    assert.equal(await waitFor(() => service.getTeam(conflicted.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");
    linear.editOnNextTitleUpdate({ description: "A concurrent edit changed the requirements" });
    service.updateTeam({ ...conflicted, title: "Second model title" }, true);
    const blocked = await waitFor(() => service.getTeam(conflicted.id), value => value?.status === "blocked", 15000);
    assert.match(blocked.reason!, /requirements or parent changed/);

    const beforeCreate = makeRun("Original request title");
    service.updateTeam(beforeCreate, true);
    service.updateTeam({ ...beforeCreate, title: "Named before issue creation" }, true);
    assert.equal(await waitFor(() => service.getTeam(beforeCreate.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");
    assert.equal(linear.issues.get(beforeCreate.id)!.title, "Named before issue creation");
    assert.equal(linear.calls.some(call => call.operation === "InfiniteLinearIssueUpdate" && call.variables.id === beforeCreate.id), false,
      "A title change before issueCreate must update its saved input, not issueUpdate later");
    assert.deepEqual(linear.violations, []);
  } finally { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a lost issue title acknowledgement is reconciled by the next read", { timeout: 45000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-retitle-lost-ack-"));
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "retitle", name: "Retitle", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  const service = new LinearService(config, randomBytes(32));
  const run = { id: randomUUID(), projectId: "retitle", title: "Request title", objective: "Review the requested change", status: "implementing",
    revision: 1, members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun;
  try {
    service.updateTeam(run, true);
    service.start();
    assert.equal(await waitFor(() => service.getTeam(run.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");
    linear.dropNextResponse("InfiniteLinearIssueUpdate");
    service.updateTeam({ ...run, title: "Model title" }, true);
    const issueId = run.id;
    await waitFor(() => linear.lostResponses.length, count => count === 1, 15000);
    assert.equal(linear.issues.get(issueId)?.title, "Model title", "Linear committed the title even though the acknowledgement was lost");
    linear.restore();

    service.updateTeam({ ...run, title: "Model title", members: [{ memberId: randomUUID(), status: "queued" }] } as unknown as TeamRun, true);
    const reconciled = await waitFor(() => service.getTeam(run.id), value => value?.status === "synced" && value.issue?.title === "Model title", 15000);
    assert.equal(reconciled.status, "synced");
    assert.equal(linear.calls.filter(call => call.operation === "InfiniteLinearIssueUpdate").length, 1,
      "the read that confirms the landed title must clear the pending retitle without another update");
    assert.deepEqual(linear.violations, []);
  } finally { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a rename that commits after a newer one is accepted and reverted; an owner edit back to an acknowledged title still blocks", { timeout: 60000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-retitle-late-"));
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "retitle", name: "Retitle", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  const service = new LinearService(config, randomBytes(32));
  const run = { id: randomUUID(), projectId: "retitle", title: "Request title", objective: "Review the requested change", status: "implementing",
    revision: 1, members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun;
  const refresh = (title: string) => service.updateTeam({ ...run, title, members: [{ memberId: randomUUID(), status: "queued" }] } as unknown as TeamRun, true);
  const updates = () => linear.calls.filter(call => call.operation === "InfiniteLinearIssueUpdate").length;
  try {
    service.updateTeam(run, true);
    service.start();
    assert.equal(await waitFor(() => service.getTeam(run.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");

    linear.holdNextTitleUpdate();
    service.updateTeam({ ...run, title: "Model title" }, true);
    await waitFor(() => updates(), count => count === 1, 15000);
    linear.restore();
    refresh("Model title");
    await waitFor(() => service.getTeam(run.id), value => value?.status === "synced" && value.issue?.title === "Request title", 15000);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(updates(), 1, "A routine read does not reset the rename backoff");

    service.updateTeam({ ...run, title: "Brief title" }, true);
    await waitFor(() => service.getTeam(run.id), value => value?.status === "synced" && value.issue?.title === "Brief title", 15000);
    linear.commitHeldTitleUpdate();
    refresh("Brief title");
    const restored = await waitFor(() => service.getTeam(run.id), value => value?.status === "blocked" || (value?.status === "synced" && linear.issues.get(run.id)?.title === "Brief title" && value.issue?.title === "Brief title"), 15000);
    assert.equal(restored.status, "synced", restored.reason);

    service.updateTeam({ ...run, title: "Final title" }, true);
    await waitFor(() => service.getTeam(run.id), value => value?.status === "synced" && value.issue?.title === "Final title", 15000);
    linear.editIssue(run.id, { title: "Brief title" });
    refresh("Final title");
    const edited = await waitFor(() => service.getTeam(run.id), value => value?.status === "blocked", 15000);
    assert.match(edited.reason!, /requirements or parent changed/);
    assert.deepEqual(linear.violations, []);
  } finally { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});

test("an unanswered rename stays host-authored across a restart and a later acknowledged retry of the same title", { timeout: 90000 }, async () => {
  const f = await retitleFixture();
  const updates = () => f.linear.calls.filter(call => call.operation === "InfiniteLinearIssueUpdate").length;
  try {
    await f.start();
    f.linear.holdNextTitleUpdate();
    f.service.updateTeam({ ...f.run, title: "Model title" }, true);
    await waitFor(() => updates(), count => count === 1);
    f.linear.restore();
    f.service.close();
    f.restart();
    await waitFor(() => f.service.getTeam(f.run.id), value => value?.status === "synced" && value.issue?.title === "Model title", 45000);
    assert.equal(updates(), 2);
    f.service.updateTeam({ ...f.run, title: "Brief title" }, true);
    await waitFor(() => f.service.getTeam(f.run.id), value => value?.status === "synced" && value.issue?.title === "Brief title", 15000);
    f.linear.commitHeldTitleUpdate();
    f.service.updateTeam({ ...f.run, title: "Brief title", members: [{ memberId: randomUUID(), status: "queued" }] } as unknown as TeamRun, true);
    const result = await waitFor(() => f.service.getTeam(f.run.id), value => value?.status === "blocked"
      || (value?.status === "synced" && f.linear.issues.get(f.run.id)?.title === "Brief title" && value.issue?.title === "Brief title" && updates() === 4), 15000);
    assert.equal(result.status, "synced", result.reason);
    assert.deepEqual(f.linear.violations, []);
  } finally { await f.close(); }
});

test("a rename Linear answered with a refusal is not host evidence later", { timeout: 90000 }, async () => {
  const f = await retitleFixture();
  const updates = () => f.linear.calls.filter(call => call.operation === "InfiniteLinearIssueUpdate").length;
  try {
    await f.start();
    f.linear.rejectNextTitleUpdate();
    f.service.updateTeam({ ...f.run, title: "Model title" }, true);
    await waitFor(() => updates(), count => count === 1);
    f.service.updateTeam({ ...f.run, title: "Brief title" }, true);
    await waitFor(() => f.service.getTeam(f.run.id), value => value?.status === "synced" && value.issue?.title === "Brief title", 45000);
    f.linear.editIssue(f.run.id, { title: "Model title" });
    f.service.updateTeam({ ...f.run, title: "Brief title", members: [{ memberId: randomUUID(), status: "queued" }] } as unknown as TeamRun, true);
    const edited = await waitFor(() => f.service.getTeam(f.run.id), value => value?.status === "blocked", 15000);
    assert.match(edited.reason!, /requirements or parent changed/);
  } finally { await f.close(); }
});

async function retitleFixture(projectId?: string) {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-retitle-regression-")), key = randomBytes(32);
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "retitle", name: "Retitle", path: root, linear: { teamId: linear.teamId, ...(projectId ? { projectId } : {}) } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  let service = new LinearService(config, key);
  const run = { id: randomUUID(), projectId: "retitle", title: "Request title", objective: "Review the requested change", status: "implementing",
    revision: 1, members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun;
  return { linear, run, get service() { return service; },
    async start() {
      service.updateTeam(run, true); service.start();
      assert.equal(await waitFor(() => service.getTeam(run.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");
    },
    restart() { service.close(); service = new LinearService(config, key); service.start(); },
    async close() { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

for (const successor of ["Brief title", "Request title"])
test(`a superseded title with a lost acknowledgement survives restart and sends ${successor}`, { timeout: 30000 }, async () => {
  const f = await retitleFixture();
  try {
    await f.start();
    f.linear.dropNextResponse("InfiniteLinearIssueUpdate");
    f.service.updateTeam({ ...f.run, title: "Model title" }, true);
    await waitFor(() => f.linear.lostResponses.length, count => count === 1);
    assert.equal(f.linear.issues.get(f.run.id)?.title, "Model title");
    assert.equal(f.service.getTeam(f.run.id)?.status, "synced", "A lost rename acknowledgement must not gate execution");
    for (let i = 0; i < 2; i++) f.service.updateTeam({ ...f.run, title: successor }, true);
    f.service.close();
    f.linear.restore();
    f.restart();
    const result = await waitFor(() => f.service.getTeam(f.run.id), value => value?.status === "blocked"
      || value?.status === "synced" && value.issue?.title === successor, 15000);
    assert.equal(result?.status, "synced", result?.reason);
    assert.equal(f.linear.issues.get(f.run.id)?.title, successor);
    assert.deepEqual(f.linear.calls.filter(call => call.operation === "InfiniteLinearIssueUpdate").map(call => call.variables.input.title),
      ["Model title", successor], "Reconcile the durable attempt before sending its successor exactly once");
    assert.deepEqual(f.linear.violations, []);
  } finally { await f.close(); }
});

for (const gate of ["completed", "canceled", "unsupported", "archived", "id", "team", "parent", "project"] as const)
test(`title update responses enforce the ${gate} gate`, { timeout: 30000 }, async () => {
  const f = await retitleFixture(gate === "project" ? randomUUID() : undefined);
  try {
    await f.start();
    const change = gate === "archived" ? { archivedAt: new Date().toISOString() }
      : gate === "id" ? { id: randomUUID() }
      : ["team", "parent", "project"].includes(gate) ? { [gate]: { id: randomUUID() } }
      : { state: { id: randomUUID(), name: "Changed workflow", type: gate } };
    f.linear.editOnNextTitleUpdate(change);
    f.service.updateTeam({ ...f.run, title: "Model title" }, true);
    const result = await waitFor(() => f.service.getTeam(f.run.id), value => value?.status === "blocked" || value?.issue?.title === "Model title", 15000);
    assert.equal(result?.status, "blocked", `The ${gate} change must stop execution even in a successful rename response`);
    assert.match(result.reason!, ["id", "team", "parent", "project"].includes(gate)
      ? /different team, project, or parent|requirements or parent changed/ : /closed, archived, or uses an unsupported workflow state/);
    assert.deepEqual(f.linear.violations, []);
  } finally { await f.close(); }
});

for (const acknowledgement of ["received", "lost"] as const)
test(`a title rename with a ${acknowledgement} acknowledgement rejects project moves without a configured project`, { timeout: 30000 }, async () => {
  const f = await retitleFixture();
  try {
    await f.start();
    f.linear.editOnNextTitleUpdate({ project: { id: randomUUID() } });
    if (acknowledgement === "lost") f.linear.dropNextResponse("InfiniteLinearIssueUpdate");
    f.service.updateTeam({ ...f.run, title: "Model title" }, true);
    if (acknowledgement === "lost") {
      await waitFor(() => f.linear.lostResponses.length, count => count === 1);
      f.service.close(); f.linear.restore(); f.restart();
    }
    const result = await waitFor(() => f.service.getTeam(f.run.id), value => value?.status === "blocked" || value?.issue?.title === "Model title", 15000);
    assert.equal(result?.status, "blocked", "A title-only exception must not accept a project move");
    assert.match(result.reason!, /requirements or parent changed|project/);
    assert.deepEqual(f.linear.violations, []);
  } finally { await f.close(); }
});

test("a blocked run's issue gets its reason, next step and a Blocked label until the run moves again", { timeout: 60000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "inf-linear-flag-"));
  let service: LinearService | undefined;
  try {
    const apiKeyFile = join(root, "linear-key");
    writeFileSync(apiKeyFile, linear.apiKey, { mode: 0o600 });
    const config = { stateDir: join(root, "state"), linear: { apiKeyFile, endpoint: linear.endpoint },
      projects: [{ id: "flagged", name: "Flagged", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
    service = new LinearService(config, randomBytes(32));
    const run = { id: randomUUID(), projectId: "flagged", title: "Smart alarm", objective: "Stop alarms once I am awake.", status: "implementing",
      revision: 3, members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun;
    service.updateTeam(run, true); service.start();
    await waitFor(async () => service!.getTeam(run.id)?.status, status => status === "synced", 15000);
    const issueId = service.getTeam(run.id)!.issue!.id;
    const applied = () => [...(linear.issueLabels.get(issueId) ?? [])].map(id => linear.labels.get(id)!.name);

    run.status = "blocked"; run.reason = "An agent showed no activity twice on the same assignment. Its workspace was preserved.";
    service.updateTeam(run, true);
    assert.ok(![...linear.comments.values()].some(comment => comment.body.includes("Status: blocked")), "The blocked evidence waits for the host's resume answer");
    service.updateTeam(run, true, true);
    await waitFor(async () => applied(), names => names.includes("Blocked"), 15000);
    const blocked = [...linear.comments.values()].find(comment => comment.body.includes("Status: blocked"))!;
    assert.match(blocked.body, /Reason: An agent showed no activity twice on the same assignment\./);
    assert.match(blocked.body, new RegExp(`Next step: run \`infinite team resume ${run.id}\` to replan`));
    assert.equal(linear.labels.size, 1, "The label is created once in the run's team");

    run.status = "planning"; run.revision = 4; run.reason = undefined;
    service.updateTeam(run, true, false);
    await waitFor(async () => applied(), names => names.length === 0, 15000);
    assert.equal(linear.labels.size, 1);

    linear.labels.clear();
    run.status = "blocked"; run.revision = 5; run.reason = "The host restarted during a workspace or verification operation.";
    service.updateTeam(run, true, false);
    await waitFor(async () => applied(), names => names.includes("Blocked"), 15000);
    assert.equal(linear.labels.size, 1, "A replacement label is created once");

    linear.rateLimitLabelLookups(true);
    const lookups = linear.calls.filter(call => call.operation === "InfiniteLinearLabels").length;
    const second = { ...run, id: randomUUID(), title: "Second run", status: "implementing", revision: 1, reason: undefined } as unknown as TeamRun;
    service.updateTeam(second, true);
    await waitFor(async () => service!.getTeam(second.id)?.status, status => status === "synced", 15000);
    second.status = "blocked"; second.reason = "An agent exceeded its one-hour runtime limit. Its workspace was preserved.";
    (service as unknown as { labels: Map<string, string> }).labels.clear();
    service.updateTeam(second, true, true);
    await waitFor(async () => linear.calls.filter(call => call.operation === "InfiniteLinearLabels").length, count => count > lookups, 15000);
    second.status = "paused"; second.revision = 2;
    service.updateTeam(second, true, false);
    await waitFor(async () => [...linear.comments.values()].some(comment => comment.issue.id === service!.getTeam(second.id)!.issue!.id && comment.body.includes("Status: paused")), Boolean, 15000);
    assert.equal(service.getTeam(second.id)?.status, "synced");
    linear.rateLimitLabelLookups(false);

    linear.rateLimitLabelChanges(true);
    const third = { ...run, id: randomUUID(), title: "Third run", status: "implementing", revision: 1, reason: undefined } as unknown as TeamRun;
    service.updateTeam(third, true);
    await waitFor(async () => service!.getTeam(third.id)?.status, status => status === "synced", 15000);
    (service as unknown as { labels: Map<string, string> }).labels.set(linear.teamId, [...linear.labels.keys()][0]);
    const before = { lookups: linear.calls.filter(call => call.operation === "InfiniteLinearLabels").length, adds: linear.calls.filter(call => call.operation === "InfiniteLinearIssueAddLabel").length };
    third.status = "blocked"; third.reason = "An agent exceeded its one-hour runtime limit. Its workspace was preserved.";
    service.updateTeam(third, true, true);
    await waitFor(async () => linear.calls.filter(call => call.operation === "InfiniteLinearIssueAddLabel").length, count => count > before.adds, 15000);
    await new Promise(resolve => setTimeout(resolve, 2000));
    assert.equal(linear.calls.filter(call => call.operation === "InfiniteLinearIssueAddLabel").length, before.adds + 1, "The rate-limited add waits for its delay");
    assert.equal(linear.calls.filter(call => call.operation === "InfiniteLinearLabels").length, before.lookups, "A rate limit is not mistaken for a deleted label");
    linear.rateLimitLabelChanges(false);

    linear.failLabelLookups(true);
    const fresh = new LinearService({ ...config, stateDir: join(root, "isolated-state") } as Config, randomBytes(32));
    const other = { ...run, id: randomUUID(), title: "Another run", status: "implementing", revision: 1 } as unknown as TeamRun;
    fresh.updateTeam(other, true); fresh.start();
    await waitFor(async () => fresh.getTeam(other.id)?.status, status => status === "synced", 15000);
    other.status = "blocked"; other.reason = "The Linear issue changed.";
    fresh.updateTeam(other, true, false);
    await waitFor(async () => linear.calls.filter(call => call.operation === "InfiniteLinearLabels").length, count => count >= 2, 15000);
    await waitFor(async () => fresh.getTeam(other.id)?.status, status => status === "synced", 15000);
    await waitFor(async () => [...linear.comments.values()].find(comment => comment.issue.id === fresh.getTeam(other.id)!.issue!.id && comment.body.includes("Status: blocked")), Boolean, 15000);
    assert.equal(linear.issueLabels.get(fresh.getTeam(other.id)!.issue!.id)?.size ?? 0, 0, "A failed lookup leaves the issue unlabelled until a later retry");
    assert.match([...linear.comments.values()].find(comment => comment.issue.id === fresh.getTeam(other.id)!.issue!.id && comment.body.includes("Status: blocked"))!.body,
      /Next step: inspect the run's evidence, then start a new run to continue\./);
    fresh.close();
    assert.deepEqual(linear.violations, []);
  } finally { service?.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a run that blocks while no client is reading still gets its reason and next step on Linear", { timeout: 120000 }, async () => {
  const linear = await startLinearServer();
  const f = await fixture("unreported");
  try {
    const apiKeyFile = join(f.host.root, "linear-key");
    writeFileSync(apiKeyFile, linear.apiKey, { mode: 0o600 });
    f.host.config.linear = { apiKeyFile, endpoint: linear.endpoint };
    f.host.config.projects[0].linear = { teamId: linear.teamId };
    writeFileSync(join(f.host.root, "config.json"), JSON.stringify(f.host.config));
    await f.host.stopApi(); await f.host.start();
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const blocked = await waitFor(async () => [...linear.comments.values()].find(comment => comment.body.includes("Status: blocked")), Boolean, 90000);
    assert.match(blocked!.body, /Reason: An agent exited without a valid structured report\./);
    assert.match(blocked!.body, /Next step: inspect the run's evidence, then start a new run to continue\./);
    await waitFor(async () => [...linear.issueLabels.values()].some(applied => applied.size > 0), Boolean, 15000);
  } finally { await f.close(); await linear.close(); }
});

test("an intent decision's Linear comments hold no checker text", { timeout: 45000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-intent-"));
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "intent", name: "Intent", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  const service = new LinearService(config, randomBytes(32));
  const sentinel = ["intent", "question", "sentinel"].join("-");
  const run = { id: randomUUID(), projectId: "intent", title: "Export", objective: "Ship the export.", status: "implementing", revision: 1,
    members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun;
  try {
    service.start();
    service.updateTeam(run, true);
    await waitFor(async () => service.getTeam(run.id)?.status, status => status === "synced", 15000);
    const issue = service.getTeam(run.id)!.issue!.id;
    run.decisions = [{ id: "decision", revision: 1, question: `Checker text: ${sentinel}`, intentQuestions: ["q1", "q2"], options: [], memberId: "member",
      createdAt: new Date().toISOString(), answer: "Use the stated defaults", answeredBy: "owner", answeredAt: new Date().toISOString() }] as TeamRun["decisions"];
    service.updateTeam(run, true);
    const question = await waitFor(async () => [...linear.comments.values()].find(comment => comment.issue.id === issue && comment.body.includes("Agent question")), Boolean, 15000);
    assert.match(question!.body, /The intent check's questions q1, q2/);
    assert.doesNotMatch(question!.body, new RegExp(sentinel));
    const answer = await waitFor(async () => [...linear.comments.values()].find(comment => comment.issue.id === issue && comment.body.includes("User answer")), Boolean, 15000);
    assert.match(answer!.body, /Use the stated defaults/);
    assert.doesNotMatch(answer!.body, new RegExp(sentinel));
    assert.deepEqual(linear.violations, []);
  } finally { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Linear Markdown normalization on poll, lost create, retitle, and legacy baseline stays synced while real and code edits block permanently", { timeout: 90000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-md-norm-")), key = randomBytes(32);
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "norm", name: "Norm", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  let service = new LinearService(config, key);
  const makeRun = (objective: string, title = "Normalize requirements") => ({ id: randomUUID(), projectId: "norm", title, objective, status: "implementing",
    revision: 1, members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun);
  const poll = async (run: TeamRun, title = run.title) => {
    const before = linear.calls.filter(call => call.operation === "InfiniteLinearIssues").length;
    service.updateTeam({ ...run, title, members: [{ memberId: randomUUID(), status: "queued" }] } as unknown as TeamRun, true);
    service.getTeam(run.id, true);
    await waitFor(async () => linear.calls.filter(call => call.operation === "InfiniteLinearIssues").length, count => count > before, 15000);
    return waitFor(async () => service.getTeam(run.id), value => value?.status === "synced" || value?.status === "blocked", 15000);
  };
  const rawObjective = "Overview   \t\n\n\nKeep [local path omitted] and foo_bar and https://example.com/a_b and https://example.com/c\n- First item  \n  - Nested item\t\nSee [docs](https://example.com/a) and [guide](guide) and <https://example.com/b\\_c>\n\n   \n\t\n```ts\nconst x = 1;  \n    ```\n+ inside\n\n\nconst y = 2;\n```\n\n\n~~~ts\n* keep = 1;\n\n\nconst q = 2;\n~~~\n\n> ```ts\n> + qkeep\n>\n>\n> const z = 1;  \n> ```\n\n    + ind\n\n\n    const k = 1;  \n\nMatch `first\na\\.b` and ``c\\.d`` and ```e\\.f``` only";
  const normalizedObjective = "Overview\n\nKeep \\[local path omitted\\] and foo\\_bar and [https://example.com/a\\_b](<https://example.com/a_b>) and <https://example.com/c>\n* First item\n  + Nested item\nSee [docs](https://example.com/a) and [guide](guide) and <https://example.com/b\\_c>\n\n```ts\nconst x = 1;  \n    ```\n+ inside\n\n\nconst y = 2;\n```\n\n~~~ts\n* keep = 1;\n\n\nconst q = 2;\n~~~\n\n> ```ts\n> + qkeep\n>\n>\n> const z = 1;  \n> ```\n\n    + ind\n\n\n    const k = 1;  \n\nMatch `first\na\\.b` and ``c\\.d`` and ```e\\.f``` only";
  try {
    service.start();
    const run = makeRun(rawObjective);
    service.updateTeam(run, true);
    assert.equal(await waitFor(async () => service.getTeam(run.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");
    const issueId = service.getTeam(run.id)!.issue!.id, originalDescription = linear.issues.get(issueId)!.description;

    linear.editIssue(issueId, { description: normalizedObjective });
    const afterNormPoll = await poll(run);
    assert.equal(afterNormPoll.status, "synced", afterNormPoll.reason);
    assert.equal(afterNormPoll.issue?.description, normalizedObjective);

    linear.editOnNextTitleUpdate({ description: rawObjective });
    service.updateTeam({ ...run, title: "Normalized retitle" }, true);
    const afterRetitle = await waitFor(async () => service.getTeam(run.id),
      value => value?.status === "blocked" || (value?.status === "synced" && value.issue?.title === "Normalized retitle"), 15000);
    assert.equal(afterRetitle.status, "synced", afterRetitle.reason);

    linear.editIssue(issueId, { description: normalizedObjective.replace("Overview", "Changed overview") });
    const blockedProse = await poll(run, "Normalized retitle");
    assert.equal(blockedProse.status, "blocked");
    assert.match(blockedProse.reason!, /requirements or parent changed/);

    linear.editIssue(issueId, { description: originalDescription });
    const afterRevert = await poll(run, "Normalized retitle");
    assert.equal(afterRevert.status, "blocked", "A genuinely blocked run must never unblock on revert");
    assert.equal(afterRevert.issue?.description, originalDescription);

    linear.dropNextResponse("InfiniteLinearIssueCreate");
    const recovered = makeRun(rawObjective, "Recovered markdown");
    service.updateTeam(recovered, true);
    await waitFor(async () => linear.lostResponses.length, count => count === 1, 15000);
    linear.editIssue(linear.lostResponses[0].id, { description: normalizedObjective });
    linear.restore();
    const recoveredStatus = await waitFor(async () => service.getTeam(recovered.id), value => value?.status === "synced" || value?.status === "blocked", 20000);
    assert.equal(recoveredStatus.status, "synced", recoveredStatus.reason);

    for (const [label, mutated] of [
      ["fenced blank line collapse", normalizedObjective.replace("+ inside\n\n\nconst y = 2;", "+ inside\n\nconst y = 2;")],
      ["fenced trailing space strip", normalizedObjective.replace("const x = 1;  ", "const x = 1;")],
      ["four-space closer inside fence", normalizedObjective.replace("+ inside", "- inside")],
      ["tilde fenced blank line collapse", normalizedObjective.replace("* keep = 1;\n\n\nconst q = 2;", "* keep = 1;\n\nconst q = 2;")],
      ["tilde fenced bullet marker edit", normalizedObjective.replace("* keep = 1;", "- keep = 1;")],
      ["quoted fence marker edit", normalizedObjective.replace("> + qkeep", "> - qkeep")],
      ["quoted fence blank collapse", normalizedObjective.replace("> + qkeep\n>\n>\n> const z", "> + qkeep\n>\n> const z")],
      ["indented code marker edit", normalizedObjective.replace("    + ind", "    - ind")],
      ["indented code blank collapse", normalizedObjective.replace("    + ind\n\n\n    const k", "    + ind\n\n    const k")],
      ["multiline inline code edit", normalizedObjective.replace("`first\na\\.b`", "`first\na.b`")],
      ["double-backtick inline edit", normalizedObjective.replace("``c\\.d``", "``c.d``")],
      ["triple-backtick inline edit", normalizedObjective.replace("```e\\.f```", "```e.f```")],
      ["escaped inline code edit", normalizedObjective.replace("``c\\.d``", "\\`\\`c\\.d\\`\\`")],
      ["real link target edit", normalizedObjective.replace("https://example.com/a)", "https://example.com/b)")],
      ["escaped active link edit", normalizedObjective.replace("[docs](https://example.com/a)", "\\[docs\\](https://example.com/a)")],
      ["relative link fold edit", normalizedObjective.replace("[guide](guide)", "guide")],
      ["angle autolink backslash edit", normalizedObjective.replace("<https://example.com/b\\_c>", "<https://example.com/b_c>")],
    ] as const) {
      const target = makeRun(rawObjective, `Check ${label}`);
      service.updateTeam(target, true);
      assert.equal(await waitFor(async () => service.getTeam(target.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");
      linear.editIssue(service.getTeam(target.id)!.issue!.id, { description: mutated });
      const checked = await poll(target);
      assert.equal(checked.status, "blocked", `Expected block for ${label}`);
      assert.match(checked.reason!, /requirements or parent changed/);
    }

    linear.dropNextResponse("InfiniteLinearIssueCreate");
    const unclosed = makeRun("```ts\nconst e = 1;  \n\n", "Unclosed fence check");
    service.updateTeam(unclosed, true);
    await waitFor(async () => linear.lostResponses.length, count => count === 2, 15000);
    linear.editIssue(linear.lostResponses[1].id, { description: "```ts\nconst e = 1;\n" });
    linear.restore();
    const unclosedStatus = await waitFor(async () => service.getTeam(unclosed.id), value => value?.status === "synced" || value?.status === "blocked", 20000);
    assert.equal(unclosedStatus.status, "blocked", "Trimming an unclosed fence must block");
    assert.match(unclosedStatus.reason!, /no longer matches the saved requirements/);

    const legacy = makeRun(rawObjective, "Legacy markdown baseline");
    const legacyAttack = makeRun("[https://example.com/x](https://example.com/x)", "Legacy first-poll attack");
    service.updateTeam(legacy, true); service.updateTeam(legacyAttack, true);
    assert.equal(await waitFor(async () => service.getTeam(legacy.id)?.status, status => status === "synced", 15000), "synced");
    assert.equal(await waitFor(async () => service.getTeam(legacyAttack.id)?.status, status => status === "synced", 15000), "synced");
    const legacyHash = (iss: { title: string; description: string; team: { id: string }; parent: { id: string } | null }) =>
      createHash("sha256").update(JSON.stringify({ title: iss.title, description: (iss.description ?? "").replace(/\r\n/g, "\n").trim(), teamId: iss.team.id, parentId: iss.parent?.id ?? null })).digest("hex");
    const legacyId = service.getTeam(legacy.id)!.issue!.id, attackId = service.getTeam(legacyAttack.id)!.issue!.id;
    service.close();
    for (const [runId, issId] of [[legacy.id, legacyId], [legacyAttack.id, attackId]] as const) {
      const rp = join(config.stateDir, "linear", `team-${runId}.sealed`), rk = `linear:team:${runId}`;
      const st = unseal<{ baseline?: string } & Record<string, unknown>>(key, rk, readFileSync(rp, "utf8"));
      st.baseline = legacyHash(linear.issues.get(issId)!); writeSealed(rp, key, rk, st);
    }
    linear.editIssue(legacyId, { description: normalizedObjective });
    linear.editIssue(attackId, { description: "\\[https://example.com/x\\](https://example.com/x)" });
    service = new LinearService(config, key);
    service.start();
    const upgraded = await poll(legacy);
    assert.equal(upgraded.status, "synced", upgraded.reason);
    const attackPolled = await poll(legacyAttack);
    assert.equal(attackPolled.status, "blocked", "First poll after legacy upgrade must block unauthorized escaped-link edit");
    assert.match(attackPolled.reason!, /requirements or parent changed/);
    linear.editIssue(legacyId, { description: normalizedObjective.replace("Overview", "Edited after upgrade") });
    const afterUpgradeEdit = await poll(legacy);
    assert.equal(afterUpgradeEdit.status, "blocked");
    assert.match(afterUpgradeEdit.reason!, /requirements or parent changed/);
    assert.deepEqual(linear.violations, []);
  } finally { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Linear evidence comments accept Markdown normalization on create and retry while rejecting content edits", { timeout: 60000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "infinite-linear-comment-norm-"));
  const config = { stateDir: join(root, "state"), linear: { apiKeyFile: join(root, "linear-key"), endpoint: linear.endpoint },
    projects: [{ id: "comment-norm", name: "Comment Norm", path: root, linear: { teamId: linear.teamId } }] } as unknown as Config;
  writeFileSync(config.linear!.apiKeyFile, linear.apiKey, { mode: 0o600 });
  const service = new LinearService(config, randomBytes(32));
  const run = { id: randomUUID(), projectId: "comment-norm", title: "Evidence check", objective: "Verify evidence comments", status: "implementing",
    revision: 1, members: [], checks: [], steering: [], decisions: [] } as unknown as TeamRun;
  const normalizeBody = (body: string) => body.replace(/\[local path omitted\]/g, "\\[local path omitted\\]").replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+$/gm, "").replace(/^([ \t]*)- /gm, "$1* ").replace(/(?<![\[(<])https?:\/\/[^\s)>]+/g, url => `[${url}](<${url}>)`);
  try {
    service.start();
    service.updateTeam(run, true);
    assert.equal(await waitFor(async () => service.getTeam(run.id)?.status, status => status === "synced" || status === "blocked", 15000), "synced");
    const issueId = service.getTeam(run.id)!.issue!.id;

    linear.dropNextResponse("InfiniteLinearCommentCreate", "User direction for feature revision 2");
    const directionText = "Check [local path omitted]   \n\n\n- Keep https://example.com/spec\n\n```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nMatch `a\\.b`";
    service.updateTeam({ ...run, steering: [{ revision: 2, text: directionText, createdAt: new Date().toISOString() }] } as unknown as TeamRun, true);
    await waitFor(async () => linear.lostResponses.length, count => count === 1, 15000);
    const lost = linear.lostResponses[0], storedComment = linear.comments.get(lost.id)!;
    const [head, codeAndTail] = storedComment.body.split("```ts\n");
    storedComment.body = `${normalizeBody(head)}\`\`\`ts\n${codeAndTail}`;
    linear.restore();

    const reconciled = await waitFor(async () => service.getTeam(run.id),
      value => value?.status === "blocked" || (value?.status === "synced" && linear.calls.some(call => call.operation === "InfiniteLinearComment" && call.variables.filter?.id?.eq === lost.id)), 20000);
    assert.equal(reconciled.status, "synced", reconciled.reason);
    assert.equal(linear.calls.filter(call => call.operation === "InfiniteLinearCommentCreate" && call.variables.input?.id === lost.id).length, 1);

    const directCalls: string[] = [];
    const directServer = createServer(async (request, response) => {
      let body = ""; for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body), op = parsed.operationName;
      directCalls.push(op);
      const reply = (data: unknown) => response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data }));
      if (op === "InfiniteLinearIssueCreate") {
        const input = parsed.variables.input;
        reply({ issueCreate: { success: true, issue: { id: input.id, identifier: "NORM-1", url: "https://linear.app/example/issue/NORM-1",
          title: input.title, description: input.description, updatedAt: new Date().toISOString(), archivedAt: null,
          team: { id: linear.teamId }, project: null, parent: null, state: { id: randomUUID(), name: "Todo", type: "unstarted" } } } });
        return;
      }
      if (op === "InfiniteLinearCommentCreate") {
        const input = parsed.variables.input;
        reply({ commentCreate: { success: true, comment: { id: input.id, issue: { id: input.issueId }, body: normalizeBody(input.body) } } });
        return;
      }
      reply({ issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } });
    });
    await new Promise<void>((resolve, reject) => { directServer.once("error", reject); directServer.listen(0, "127.0.0.1", resolve); });
    const addr = directServer.address() as { port: number }, directRoot = mkdtempSync(join(tmpdir(), "infinite-linear-direct-comment-"));
    const directKeyFile = join(directRoot, "linear-key"); writeFileSync(directKeyFile, linear.apiKey, { mode: 0o600 });
    const directService = new LinearService({ stateDir: join(directRoot, "state"), linear: { apiKeyFile: directKeyFile, endpoint: `http://127.0.0.1:${addr.port}/graphql` },
      projects: [{ id: "direct", name: "Direct", path: directRoot, linear: { teamId: linear.teamId } }] } as unknown as Config, randomBytes(32));
    try {
      const directRun = { id: randomUUID(), projectId: "direct", title: "Direct comment", objective: "Test direct create", status: "implementing",
        revision: 1, members: [], checks: [], steering: [{ revision: 2, text: "Use [local path omitted]   \n\n\n- item", createdAt: new Date().toISOString() }], decisions: [] } as unknown as TeamRun;
      directService.start(); directService.updateTeam(directRun, true);
      const directSynced = await waitFor(async () => directService.getTeam(directRun.id),
        value => value?.status === "blocked" || (value?.status === "synced" && directCalls.includes("InfiniteLinearCommentCreate")), 15000);
      assert.equal(directSynced.status, "synced", directSynced.reason);
    } finally {
      directService.close(); directServer.closeAllConnections();
      await new Promise<void>(resolve => directServer.close(() => resolve()));
      rmSync(directRoot, { recursive: true, force: true });
    }

    linear.dropNextResponse("InfiniteLinearCommentCreate", "User direction for feature revision 3");
    service.updateTeam({ ...run, steering: [
      { revision: 2, text: directionText, createdAt: new Date().toISOString() },
      { revision: 3, text: "Keep `first\na\\.b` intact", createdAt: new Date().toISOString() },
    ] } as unknown as TeamRun, true);
    await waitFor(async () => linear.lostResponses.length, count => count === 2, 15000);
    const altered = linear.comments.get(linear.lostResponses[1].id)!;
    altered.body = altered.body.replace("`first\na\\.b`", "`first\na.b`");
    linear.restore();

    const conflicted = await waitFor(async () => service.getTeam(run.id), value => value?.status === "blocked", 20000);
    assert.match(conflicted.reason!, /evidence receipt conflicts/);
    assert.equal(linear.issues.get(issueId)!.id, issueId);
    assert.deepEqual(linear.violations, []);
  } finally { service.close(); await linear.close(); rmSync(root, { recursive: true, force: true }); }
});
