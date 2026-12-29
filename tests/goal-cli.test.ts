import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleClientCommand, parseClientArgs } from "../packages/host/src/client.js";
import { HttpError } from "../packages/host/src/client-api.js";
import { hashToken } from "../packages/host/src/config.js";
import type { FuseView } from "../packages/host/src/fuse/service.js";
import { GOAL_USAGE, goalListLines, goalStatusLines, spendCeilingLines } from "../packages/host/src/goal-cli.js";
import { goalMetricsRead } from "../packages/host/src/goal-metrics.js";
import type { GoalCycle, ProductGoal } from "../packages/host/src/goal-types.js";
import { GoalService } from "../packages/host/src/goals.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { handleGoalClientCommand } from "../packages/host/src/objective-cli.js";
import { commandDigest } from "../packages/host/src/objective-input.js";
import type { ProjectGroup, ProjectGroupList } from "../packages/host/src/project-group-types.js";
import { createRelayServer } from "../packages/host/src/relay.js";
import type { TeamLineup } from "../packages/host/src/team-types.js";
import { inProcessHost, waitFor } from "./helpers.js";
import { listen } from "./remote-fixture.js";

const G = "5f0c2a6e-1b7d-4c3a-9e8f-2d4b6a8c0e12";
const AT = "2026-12-30T00:00:00.000Z";
type Options = Parameters<typeof handleGoalClientCommand>[1];

const group = (id: string, repos: { primary: string; other?: string }[]): ProjectGroup => ({
  id, name: id, kind: "owner", hidden: false, implicit: false, revision: 1, createdAt: AT, updatedAt: AT,
  repos: repos.map(({ primary, other }) => ({ projectId: primary, name: primary, path: `/home/dev/projects/${primary}`,
    checkouts: [primary, ...(other ? [other] : [])].map((projectId, index) => ({ projectId, name: projectId, path: `/home/dev/projects/${projectId}`, primary: index === 0, teamReady: true })) })),
});
const groups: ProjectGroupList = { groups: [group("shop", [{ primary: "shop-api", other: "shop-api-alt" }]), group("pair", [{ primary: "web" }, { primary: "docs" }])], suggestions: [] };
const scope = { state: "closed" as const, hour: { launches: 0, limit: 80 } };
const fuse: FuseView = { authoritative: true, host: scope, projects: [] };
const goal = (extra: Partial<ProductGoal> = {}) => ({
  id: G, projectId: "shop-api", title: "Keep the docs correct", objective: "Keep the docs correct", status: "running", revision: 3, maxRuns: 3,
  deadlineAt: "2026-12-30T01:00:00.000Z", cycles: [], outcomes: [], ...extra,
}) as unknown as ProductGoal;

async function captured(run: () => Promise<unknown>) {
  const out: string[] = [], err: string[] = [];
  const { log, error } = console;
  console.log = (...args: unknown[]) => { out.push(args.join(" ")); };
  console.error = (...args: unknown[]) => { err.push(args.join(" ")); };
  try { await run(); } finally { Object.assign(console, { log, error }); }
  return { out: out.join("\n"), err: err.join("\n") };
}
function fakeHost(answer: (body: unknown) => unknown = () => goal()) {
  const calls: { path: string; body?: unknown }[] = [];
  const api = { async json<T = unknown>(path: string, body?: unknown): Promise<T> {
    calls.push({ path, body });
    return (path === "/project-groups" ? groups : path === "/fuse" ? fuse : answer(body)) as T;
  } };
  return { api, calls, posted: () => calls.filter(call => call.body !== undefined) };
}

test("goal start turns a sentence into one creation request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "goal-cli-"));
  const file = join(dir, "goal.json");
  writeFileSync(file, JSON.stringify({ projectId: "docs", objective: "From the file", successCriteria: "File criteria", allowedPaths: ["docs"], maxMinutes: 90 }));
  const limited = join(dir, "limited.json");
  writeFileSync(limited, JSON.stringify({ maxRuns: 2 }));
  const sentence = ["Keep", "the", "docs", "correct"];
  const repeatable = join(dir, "repeatable.json");
  writeFileSync(repeatable, JSON.stringify({ requestId: G }));
  const plain = { title: "Keep the docs correct", objective: "Keep the docs correct", successCriteria: "Keep the docs correct" };
  try {
    const cases: { words: string[]; options: Options; bound?: string; expected: object }[] = [
      { words: sentence, options: { "--project": "shop" }, expected: { ...plain, projectId: "shop-api" } },
      { words: sentence, options: { "--project": "shop-api-alt", "--success": "Links work" }, expected: { ...plain, projectId: "shop-api-alt", successCriteria: "Links work" } },
      { words: sentence, options: {}, bound: "web", expected: { ...plain, projectId: "web" } },
      { words: sentence, options: { "--project": "web", "--every": "60", "--wake": "owner,ci-failure" },
        expected: { ...plain, projectId: "web", standing: { shape: "objective", cadenceMinutes: 60, wakeOn: ["owner", "ci-failure"] } } },
      { words: [], options: { "--file": file }, expected: { title: "From the file", projectId: "docs", objective: "From the file", successCriteria: "File criteria", allowedPaths: ["docs"], maxMinutes: 90 } },
      { words: sentence, options: { "--file": file, "--project": "web", "--success": "Links work" },
        expected: { ...plain, projectId: "web", successCriteria: "Links work", allowedPaths: ["docs"], maxMinutes: 90 } },
      { words: [`${"a".repeat(120)}\nMore detail`], options: { "--project": "web" },
        expected: { title: "a".repeat(100), projectId: "web", objective: `${"a".repeat(120)}\nMore detail`, successCriteria: `${"a".repeat(120)}\nMore detail` } },
    ];
    for (const { words, options, bound, expected } of cases) {
      const host = fakeHost();
      await captured(() => handleGoalClientCommand(["start", ...words], options, host.api, () => bound));
      const [{ path, body }, ...rest] = host.posted();
      const { requestId, ...fields } = body as { requestId: string };
      assert.match(requestId, /^[0-9a-f-]{36}$/);
      assert.deepEqual([path, fields, rest], ["/goals", expected, []]);
    }

    const repeated = fakeHost();
    await captured(() => handleGoalClientCommand(["start", ...sentence], { "--project": "web", "--file": repeatable }, repeated.api));
    assert.equal((repeated.posted()[0]!.body as { requestId: string }).requestId, G, "a request ID in the file makes a repeated start return the same goal");

    const refusals: [string[], Options, RegExp][] = [
      [[], {}, /Usage: infinite goal start/],
      [sentence, { "--version": "2" }, /Usage: infinite goal start/],
      [sentence, {}, /No repository project is bound to this directory/],
      [sentence, { "--project": "pair" }, /Choose one of pair with --project: web, docs/],
      [sentence, { "--project": "web", "--every": "5" }, /nothing was sent\. standing\.cadenceMinutes: /],
      [sentence, { "--project": "web", "--every": "daily" }, /nothing was sent\. standing\.cadenceMinutes: /],
      [sentence, { "--project": "web", "--every": "60", "--wake": "mail" }, /nothing was sent\. standing\.wakeOn\.0: .*ci-failure/],
      [sentence, { "--project": "web", "--wake": "owner" }, /Add --every MINUTES/],
      [sentence, { "--project": "web", "--every": "60", "--file": limited }, /maxRuns: A standing goal has no cycle limit/],
      [sentence, { "--project": "web", "--file": join(dir, "missing.json") }, /The goal file cannot be read/],
    ];
    for (const [words, options, message] of refusals) {
      const host = fakeHost();
      await assert.rejects(handleGoalClientCommand(["start", ...words], options, host.api), message);
      assert.deepEqual(host.posted(), []);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unanswered request is sent once and names the goal to check; a refusal keeps the host's words", async () => {
  const answers: [Error, RegExp][] = [
    [new Error("fetch failed"), /did not confirm.*fetch failed Run infinite goal status [0-9a-f-]{36} before/],
    [new HttpError(502, "Host returned HTTP 502."), /did not confirm.*HTTP 502/],
    [new HttpError(413, "The reply was too large.", "response-too-large"), /did not confirm.*too large/],
    [new HttpError(409, "The operation could not be completed."), /did not confirm.*could not be completed/],
    [new HttpError(409, "The project already has work.", "project-busy"), /^The project already has work\.$/],
  ];
  for (const [failure, message] of answers) for (const positional of [["start", "Keep", "it"], ["pause", G]]) {
    const host = fakeHost(body => { if (body !== undefined) throw failure; return goal(); });
    let text = "";
    await assert.rejects(handleGoalClientCommand(positional, positional[0] === "start" ? { "--project": "web" } : {}, host.api),
      (error: Error) => { text = error.message; return message.test(text); });
    assert.equal(host.posted().length, 1);
    if (text.includes("goal status")) assert.ok(text.includes(positional[0] === "start" ? (host.posted()[0]!.body as { requestId: string }).requestId : G));
  }
});

test("an outcome answers the assessment that stopped the goal, and no other", async () => {
  const [older, newest] = [randomUUID(), randomUUID()];
  const cycles = [{ assessment: { verdictId: older } }, { assessment: { verdictId: newest } }, {}] as unknown as GoalCycle[];
  for (const [stopReason, expected] of [["provisional-met", { verdictId: newest }], ["deadline", {}]] as const) {
    const host = fakeHost(() => goal({ stopReason, cycles, status: "ready-for-review" }));
    await captured(() => handleGoalClientCommand(["outcome", G, "achieved", "Readers finish it", "Five readers"], {}, host.api));
    const { requestId: _requestId, ...fields } = host.posted()[0]!.body as { requestId: string };
    assert.deepEqual(fields, { revision: 3, result: "achieved", summary: "Readers finish it", evidence: "Five readers", ...expected });
  }
});

test("goal status prints cycles, the next cycle, the reason and each metric's latest value with its bound", () => {
  const check = { command: "npm", args: ["run", "eval"] }, command = commandDigest(check);
  const cycle = (teamId: string, number: number, extra: Partial<GoalCycle> = {}) =>
    ({ teamId, cycle: number, goalRevision: 1, status: "ready-for-review", startedAt: AT, memberCount: 4, ...extra }) as GoalCycle;
  const cycles = [cycle("t51", 51), cycle("t52", 52, { status: "blocked", reason: "A check\nfailed" })];
  const entry = (run: string, at: string, accuracy: number) => ({ run, revision: 1, head: "a".repeat(40), more: 0,
    values: [{ command, name: "accuracy", value: accuracy, at }, { command, name: "size", value: 12, at: AT }],
    bounds: [{ criterion: "c1", digest: "d", command, name: "accuracy", atLeast: 95, unit: "percent" }] });
  const metrics = goalMetricsRead({ dropped: 0, entries: [entry("t51", AT, 88), entry("t52", "2026-12-30T01:00:00.000Z", 91)] }, cycles, [check]);
  const standing = goal({ maxRuns: undefined, standing: { shape: "objective", cadenceMinutes: 60, wakeOn: ["owner"] }, cycles,
    cycleTotals: { reviewed: 48, "no-change": 1, failed: 1, excluded: 0 }, nextCycleAt: "2026-12-30T02:00:00.000Z", reason: "The spend fuse is open." });
  assert.deepEqual(goalStatusLines(standing, metrics), [
    `Keep the docs correct  ${G}`,
    "Project shop-api · running · 52 cycles, one every 60 minutes · wakes on owner",
    "Objective: Keep the docs correct",
    "Reason: The spend fuse is open.",
    "Next cycle due 2026-12-30T02:00:00.000Z",
    "Cycles:",
    "  50 earlier cycles are summarized",
    `  51  ready-for-review · started ${AT} · team t51`,
    `  52  blocked · started ${AT} · team t52 · A check failed`,
    "Latest metric values the project's checks reported:",
    "  accuracy (npm run eval): 91 in cycle 52 · bound at least 95 percent",
    "  size (npm run eval): 12 in cycle 52 · no bound",
  ]);
  const finite = goalStatusLines(goal(), undefined);
  assert.deepEqual(finite.slice(1), ["Project shop-api · running · 0 of 3 cycles", "Objective: Keep the docs correct",
    "Time limit 2026-12-30T01:00:00.000Z", "No cycle has started.", "The metric values could not be read."]);
  assert.deepEqual(goalListLines([goal({ title: "Red\u001b[31m", reason: "Waiting" })]), [`${G}  running  Red [31m  · project shop-api · 0 of 3 cycles · Waiting`]);
});

test("a start says for each period whether a spend ceiling is set", () => {
  const reading = { tokens: 1, listUsd: 1, spentUsd: 1, unmeasuredSessions: 0, available: true };
  const view: FuseView = { ...fuse, host: { ...scope, day: { ...reading, tokensLimit: 5000 } },
    projects: [{ ...scope, projectId: "web", day: { ...reading, listUsdLimit: 20, spentUsdLimit: 5 } }, { ...scope, projectId: "docs", week: { ...reading, tokensLimit: 9 } }] };
  assert.deepEqual(spendCeilingLines(view, "web"), [
    "Daily spend ceiling: $20.00 at list price for this project, $5.00 metered for this project, 5000 tokens for the host",
    "Weekly spend ceiling: not set",
  ]);
});

test("goal options and forms are refused outside their command", async () => {
  assert.deepEqual(parseClientArgs(["goal", "start", "Keep it", "--every", "60", "--wake", "owner"]).options, { "--every": "60", "--wake": "owner" });
  assert.throws(() => parseClientArgs(["--every", "60", "codex"]), /--every applies to infinite goal start\./);
  assert.throws(() => parseClientArgs(["goal", "start", "Keep it", "--minutes", "30"]), /--minutes applies to infinite start\./);
  for (const next of ["--project", "--json", "--projct"])
    assert.throws(() => parseClientArgs(["goal", "start", "Keep it", "--success", next, "docs"]), new RegExp(`Missing option value before ${next}`));
  for (const positional of [[], ["create", "x"]]) {
    const host = fakeHost();
    await assert.rejects(handleGoalClientCommand(positional, {}, host.api), { message: GOAL_USAGE });
    assert.deepEqual(host.calls, []);
  }
  for (const positional of [["list", G], ["status"], ["status", G, "x"], ["steer", G], ["pause", G, "x"], ["extend", G], ["outcome", G, "done", "a", "b"], ["outcome", G, "achieved", "a"]]) {
    const host = fakeHost();
    await assert.rejects(handleGoalClientCommand(positional, {}, host.api), new RegExp(`^Error: Usage: infinite goal ${positional[0]}`));
    assert.deepEqual(host.calls, []);
  }
  const host = fakeHost();
  await assert.rejects(handleGoalClientCommand(["pause", "5f0c2a6e"], {}, host.api), /whole goal ID/);
  await assert.rejects(handleGoalClientCommand(["extend", G, "2"], {}, host.api), /nothing was sent\. minutes: /);
  assert.deepEqual(host.posted(), []);
});

const lineup: TeamLineup = {
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  implementers: [{ id: "light", label: "Light worker", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" }],
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  evaluators: [{ id: "evaluator", label: "Evaluator", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" }],
};

test("every goal and mission time command works on a real host, directly and through the relay", { timeout: 240000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "goal-cli-host-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const repo = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, "README.md"), `${name}\n`);
    git(path, "init", "--initial-branch=main"); git(path, "add", ".");
    git(path, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Initial");
    return path;
  };
  writeFileSync(join(root, "idle.mjs"), "process.stdin.resume();\n");
  const machineId = randomUUID(), registration = randomUUID(), tokenFile = join(root, "registration.key");
  writeFileSync(tokenFile, registration, { mode: 0o600 });
  const relay = createRelayServer({ registrations: [{ machineId, tokenHash: hashToken(registration) }] });
  const relayOrigin = await listen(relay.server);
  t.after(() => relay.close());
  const registered = once(relay.server, "upgrade");
  const team = { checks: [{ command: process.execPath, args: ["-e", "0"] }] };
  const host = await inProcessHost({ configure(config) {
    const idle = { command: process.execPath, args: [join(root, "idle.mjs")] };
    config.machine = { id: machineId, label: "Test machine" };
    config.remote = { enabled: true, relay: { url: relayOrigin, tokenFile } };
    config.agents = { claude: idle, codex: idle };
    config.projects = [
      { id: "app", name: "App", path: repo("app"), autonomy: "autonomous", team },
      { id: "watched", name: "Watched", path: repo("watched"), autonomy: "supervised", team },
      { id: "docs", name: "Docs", path: repo("docs"), team },
    ];
    config.teams = { workspaceDir: join(root, "teams"), lineup, publishHeads: false };
    config.autonomy = { fuse: { project: { day: { listUsd: 900 } }, host: { week: { tokens: 900_000_000 } } } };
  } });
  t.after(() => host.stop());
  await registered;

  const read = async (id: string) => (await host.fetchApi(`/goals/${id}`)).body as ProductGoal;
  const settled = (id: string, accept: (value: ProductGoal) => boolean) => waitFor(() => read(id), accept, 30000);
  for (const [kind, connection] of [["direct", { origin: host.origin }], ["relay", { origin: relayOrigin, relay: { machineId } }]] as const) {
    const configFile = join(root, `${kind}.json`);
    writeFileSync(configFile, JSON.stringify({ ...connection, token: host.tokens.owner }), { mode: 0o600 });
    const run = async (...args: string[]) => {
      const before = process.exitCode;
      process.exitCode = 0;
      try {
        const text = await captured(() => handleClientCommand(["--client-config", configFile, ...args]));
        return { ...text, code: process.exitCode };
      } finally { process.exitCode = before; }
    };
    const ok = async (...args: string[]) => {
      const reply = await waitFor(() => run(...args), value => !/goal-(?:control-pending|launch-pending|still-active)/.test(value.err), 30000);
      assert.equal(reply.code, 0, `${kind} ${args.join(" ")}: ${reply.err}`);
      return reply.out;
    };

    const refused = await run("goal", "start", "Keep the docs correct", "--project", "watched", "--every", "60");
    assert.deepEqual([refused.code, refused.out], [1, ""]);
    assert.match(refused.err, /A standing goal needs an autonomous project\. Start a finite goal, or make the project autonomous first\./);

    const started = await ok("goal", "start", "Keep the docs correct", "--project", "app", "--every", "60", "--wake", "owner");
    const id = /Started goal (\S+) in app\./.exec(started)![1]!;
    assert.match(started, /every 60 minutes until you pause or cancel the goal/);
    assert.match(started, /Daily spend ceiling: \$900\.00 at list price for this project\nWeekly spend ceiling: 900000000 tokens for the host/);
    const created = await settled(id, value => value.activeTeamId !== undefined);
    assert.deepEqual([created.standing, created.maxRuns], [{ shape: "objective", cadenceMinutes: 60, wakeOn: ["owner"] }, undefined]);
    assert.match(await ok("goal", "status", id), new RegExp(`Project app · running · 1 cycle, one every 60 minutes · wakes on owner[^]*team ${created.activeTeamId}`));

    await ok("goal", "steer", id, "Check", "the", "links", "first");
    assert.deepEqual((await read(id)).steering.map(item => item.text), ["Check the links first"]);
    const extended = await ok("goal", "extend", id, "30");
    const { deadlineAt } = await read(id);
    assert.equal(Date.parse(deadlineAt), Date.parse(created.deadlineAt) + 30 * 60000);
    assert.ok(extended.includes(`time limit ${deadlineAt}`));
    for (const [verb, status] of [["pause", "paused"], ["resume", "running"], ["cancel", "cancelled"]] as const) {
      assert.match(await ok("goal", verb, id), new RegExp(`Goal ${id} ${verb} accepted · ${status}`));
      assert.equal((await read(id)).status, status);
    }
    await settled(id, value => value.activeTeamId === undefined);
    await ok("goal", "outcome", id, "inconclusive", "The trial ended", "No reader was asked");
    const recorded = (await read(id)).outcomes.map(({ result, summary, evidence }) => ({ result, summary, evidence }));
    assert.deepEqual(recorded, [{ result: "inconclusive", summary: "The trial ended", evidence: "No reader was asked" }]);
    assert.match(await ok("goal", "status", id), /Recorded outcome: inconclusive · The trial ended/);
    assert.match(await ok("goal", "list"), new RegExp(`${id}  cancelled  Keep the docs correct`));
    assert.match((await run("goal", "pause", randomUUID())).err, /This goal does not exist\./);

    const missionId = /Started mission (\S+) in /.exec(await ok("start", "--project", "docs", "--minutes", "30", "Write the guide"))![1]!;
    const mission = async () => (await host.fetchApi(`/missions/${missionId}`)).body as Mission;
    const before = await mission();
    assert.equal(before.maxMinutes, 30);
    await ok("mission", "extend", missionId, "15");
    assert.equal(Date.parse((await mission()).deadlineAt), Date.parse(before.deadlineAt) + 15 * 60000);
    await ok("mission", "cancel", missionId);
  }
});

test("a goal created with an upper-case request ID keeps one ID and is still there after a restart", async t => {
  const host = await inProcessHost({ configure(config) {
    config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["-e", "0"] }] };
    config.teams = { workspaceDir: join(config.stateDir, "..", "teams"), lineup, publishHeads: false };
  } });
  t.after(() => host.stop());
  const requestId = randomUUID(), project = host.config.projects[0]!.id;
  const created = await host.fetchApi("/goals", "owner", { requestId: requestId.toUpperCase(), projectId: project, title: "Guide", objective: "Guide", successCriteria: "Guide" });
  assert.deepEqual([created.status, (created.body as ProductGoal).id], [200, requestId]);
  assert.equal(new GoalService(host.config, readFileSync(host.config.keyFile), host.teams).get(requestId).title, "Guide");
});
