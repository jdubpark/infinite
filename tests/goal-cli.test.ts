import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleBoardClientCommand, resolveMissionProject } from "../packages/host/src/board-cli.js";
import { handleClientCommand, parseClientArgs } from "../packages/host/src/client.js";
import { HttpError, NoAnswerError } from "../packages/host/src/client-api.js";
import { hashToken } from "../packages/host/src/config.js";
import type { FuseView } from "../packages/host/src/fuse/service.js";
import { GOAL_USAGE, goalListLines, handleGoalControlCommand } from "../packages/host/src/goal-cli.js";
import { goalMetricsRead } from "../packages/host/src/goal-metrics.js";
import type { GoalCycle, ProductGoal } from "../packages/host/src/goal-types.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { commandDigest } from "../packages/host/src/objective-input.js";
import type { ProjectGroup, ProjectGroupList } from "../packages/host/src/project-group-types.js";
import { createRelayServer } from "../packages/host/src/relay.js";
import { inProcessHost, waitFor } from "./helpers.js";
import { git, lineup } from "./mission-harness.js";
import { listen } from "./remote-fixture.js";

const G = "5f0c2a6e-1b7d-4c3a-9e8f-2d4b6a8c0e12";
const AT = "2026-12-30T00:00:00.000Z";
type Options = Parameters<typeof handleGoalControlCommand>[1];
const goalCommand = (positional: string[], options: Options, api: Parameters<typeof handleGoalControlCommand>[2], bound?: string) =>
  handleGoalControlCommand(positional, options, api, (list, id) => resolveMissionProject(list, id, "/checkout", () => bound));

const group = (id: string, repos: { primary: string; other?: string }[]): ProjectGroup => ({
  id, name: id, kind: "owner", hidden: false, implicit: false, revision: 1, createdAt: AT, updatedAt: AT,
  repos: repos.map(({ primary, other }) => ({ projectId: primary, name: primary, path: `/home/dev/projects/${primary}`,
    checkouts: [primary, ...(other ? [other] : [])].map((projectId, index) => ({ projectId, name: projectId, path: `/home/dev/projects/${projectId}`, primary: index === 0, teamReady: true })) })),
});
const groups: ProjectGroupList = { groups: [group("shop", [{ primary: "shop-api", other: "shop-api-alt" }]), group("pair", [{ primary: "web" }, { primary: "docs" }])], suggestions: [] };
const scope = { state: "closed" as const, hour: { launches: 0, limit: 80 } };
const reading = { tokens: 1, listUsd: 1, spentUsd: 1, unmeasuredSessions: 0, available: true };
const fuse: FuseView = { authoritative: true, host: { ...scope, day: { ...reading, tokensLimit: 5000 } },
  projects: [{ ...scope, projectId: "web", day: { ...reading, listUsdLimit: 20, spentUsdLimit: 5 } }, { ...scope, projectId: "docs", week: { ...reading, tokensLimit: 9 } }] };
const goal = (extra: Partial<ProductGoal> = {}) => ({
  id: G, projectId: "shop-api", title: "Keep the docs correct", objective: "Keep the docs correct", status: "running", revision: 3, maxRuns: 3,
  deadlineAt: "2026-12-30T01:00:00.000Z", cycles: [], outcomes: [], steering: [], ...extra,
}) as unknown as ProductGoal;

async function captured(run: () => Promise<unknown>) {
  const out: string[] = [], err: string[] = [];
  const { log, error } = console;
  console.log = (...args: unknown[]) => { out.push(args.join(" ")); };
  console.error = (...args: unknown[]) => { err.push(args.join(" ")); };
  try { await run(); } finally { Object.assign(console, { log, error }); }
  return { out: out.join("\n"), err: err.join("\n") };
}
function fakeHost(answer: (body: unknown, path: string) => unknown = () => goal()) {
  const calls: { path: string; body?: unknown }[] = [];
  const api = { async json<T = unknown>(path: string, body?: unknown): Promise<T> {
    calls.push({ path, body });
    return (path === "/project-groups" ? groups : path === "/fuse" ? fuse : answer(body, path)) as T;
  } };
  return { api, calls, posted: () => calls.filter(call => call.body !== undefined) };
}

test("goal start turns a sentence into one creation request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "goal-cli-"));
  const sentence = ["Keep", "the", "docs", "correct"];
  const holding = (name: string, fields: object) => {
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify(fields));
    return path;
  };
  const file = holding("goal", { projectId: "docs", objective: "From the file", successCriteria: "File criteria", allowedPaths: ["docs"], maxMinutes: 90 });
  const plain = { title: "Keep the docs correct", objective: "Keep the docs correct", successCriteria: "Keep the docs correct" };
  try {
    const cases: { words: string[]; options: Options; bound?: string; expected: object }[] = [
      { words: sentence, options: { "--project": "shop" }, expected: { ...plain, projectId: "shop-api" } },
      { words: sentence, options: { "--project": "shop-api-alt", "--success": "Links work" }, expected: { ...plain, projectId: "shop-api-alt", successCriteria: "Links work" } },
      { words: sentence, options: {}, bound: "web", expected: { ...plain, projectId: "web" } },
      { words: sentence, options: { "--project": "web", "--every": "60", "--wake": "owner,ci-failure" },
        expected: { ...plain, projectId: "web", standing: { shape: "objective", cadenceMinutes: 60, wakeOn: ["owner", "ci-failure"] } } },
      { words: sentence, options: { "--project": "web", "--every": "60", "--base": "best" }, expected: { ...plain, projectId: "web", standing: { shape: "objective", cadenceMinutes: 60, base: "best" } } },
      { words: [], options: { "--file": file }, bound: "web", expected: { title: "From the file", projectId: "docs", objective: "From the file", successCriteria: "File criteria", allowedPaths: ["docs"], maxMinutes: 90 } },
      { words: sentence, options: { "--file": file, "--project": "web", "--success": "Links work" },
        expected: { ...plain, projectId: "web", successCriteria: "Links work", allowedPaths: ["docs"], maxMinutes: 90 } },
      { words: [`${"a".repeat(120)}\nMore detail`], options: { "--project": "web" },
        expected: { title: "a".repeat(100), projectId: "web", objective: `${"a".repeat(120)}\nMore detail`, successCriteria: `${"a".repeat(120)}\nMore detail` } },
    ];
    for (const { words, options, bound, expected } of cases) {
      const host = fakeHost();
      await captured(() => goalCommand(["start", ...words], options, host.api, bound));
      const [{ path, body }, ...rest] = host.posted();
      const { requestId, ...fields } = body as { requestId: string };
      assert.match(requestId, /^[0-9a-f-]{36}$/);
      assert.deepEqual([path, fields, rest], ["/goals", expected, []]);
    }

    const refusals: [string[], Options, RegExp, string?][] = [
      [[], {}, /Usage: infinite goal start/],
      [sentence, {}, /No repository project is bound to this directory/],
      [sentence, { "--project": "pair" }, /Choose one of pair with --project: web, docs/],
      [sentence, {}, /no longer in its project\. Choose one of shop with --project: shop-api$/, "shop"],
      [sentence, { "--project": "web", "--every": "5" }, /nothing was sent\. standing\.cadenceMinutes: /],
      [sentence, { "--project": "web", "--every": "daily" }, /nothing was sent\. standing\.cadenceMinutes: /],
      [sentence, { "--project": "web", "--every": "60", "--wake": "mail" }, /nothing was sent\. standing\.wakeOn\.0: .*ci-failure/],
      [sentence, { "--project": "web", "--wake": "owner" }, /Add --every MINUTES/],
      [sentence, { "--project": "web", "--base": "best" }, /^Error: --base applies to a standing goal\. Add --every MINUTES\.$/],
      [sentence, { "--project": "web", "--every": "60", "--base": "newest" }, /nothing was sent\. standing\.base: .*latest/],
      [sentence, { "--project": "web", "--every": "60", "--file": holding("limited", { maxRuns: 2 }) }, /maxRuns: A standing goal has no cycle limit/],
      [sentence, { "--project": "web", "--file": join(dir, "missing.json") }, /The goal file cannot be read/],
      [sentence, { "--project": "web", "--file": "/dev/zero" }, /The goal file is over 64 KiB/],
      [sentence, { "--project": "web", "--file": holding("standing", { standing: { shape: "objective" } }) }, /cannot set standing\. Use --every, --wake and --base\./],
      [sentence, { "--project": "web", "--every": "60", "--file": holding("both", { standing: { shape: "objective", wakeOn: ["owner"] } }) }, /cannot set standing/],
      [sentence, { "--project": "web", "--file": holding("parallel", { parallelism: 1 }) }, /cannot set parallelism/],
      [sentence, { "--project": "web", "--file": holding("identity", { requestId: G.toUpperCase() }) }, /cannot set requestId\. The command chooses it\./],
      [sentence, { "--project": "web", "--request-id": G }, /^Error: --request-id does not apply here\. Usage: infinite goal start/],
      [sentence, { "--project": "" }, /project ID is empty/, "web"],
      [sentence, { "--file": holding("empty-project", { projectId: "" }) }, /project ID is empty/, "web"],
      [sentence, { "--file": holding("null-project", { projectId: null }) }, /needs projectId as text/, "web"],
      [sentence, { "--file": holding("listed-project", { projectId: ["web"] }) }, /needs projectId as text/, "web"],
      [[""], { "--file": file }, /Usage: infinite goal start/, "web"],
    ];
    for (const [words, options, message, bound] of refusals) {
      const host = fakeHost();
      await assert.rejects(goalCommand(["start", ...words], options, host.api, bound), message, JSON.stringify(options));
      assert.deepEqual(host.posted(), []);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unconfirmed request is sent once and names the command that shows whether it was applied", async () => {
  type Case = [argv: string[], path: string, fields: object, check: string];
  const assessed = goal({ stopReason: "provisional-met", cycles: [{ assessment: { verdictId: G } }] as unknown as GoalCycle[] });
  const wanted = { title: "Keep it", objective: "Keep it", successCriteria: "Keep it", projectId: "web" };
  const cases: Case[] = [
    [["goal", "start", "Keep", "it", "--project", "web"], "/goals", wanted, "goal status ID"],
    [["goal", "steer", G, "Check", "the links"], `/goals/${G}/steer`, { revision: 3, text: "Check the links" }, `goal status ${G}`],
    ...["pause", "resume", "cancel"].map((verb): Case => [["goal", verb, G], `/goals/${G}/${verb}`, { revision: 3 }, `goal status ${G}`]),
    [["goal", "resume", G, "The branch", "is pushed"], `/goals/${G}/resume`, { revision: 3, text: "The branch is pushed" }, `goal status ${G}`],
    [["goal", "extend", G, "15"], `/goals/${G}/extend`, { revision: 3, minutes: 15 }, `goal status ${G}`],
    [["goal", "outcome", G, "achieved", "Done", "Read"], `/goals/${G}/outcome`, { revision: 3, result: "achieved", summary: "Done", evidence: "Read" }, `goal status ${G}`],
    [["start", "Write", "the guide", "--project", "web", "--minutes", "30"], "/missions", { groupId: "pair", objective: "Write the guide", maxMinutes: 30, checkouts: ["web"] }, "mission status ID --json"],
    [["mission", "answer", "m1", "d1", "Use", "the first"], "/missions/m1/answer/d1", { revision: 3, text: "Use the first" }, "mission status m1 --json"],
    [["mission", "steer", "m1", "Check the links"], "/missions/m1/steer", { revision: 3, text: "Check the links" }, "mission status m1 --json"],
    ...["pause", "resume", "cancel"].map((verb): Case => [["mission", verb, "m1"], `/missions/m1/${verb}`, { revision: 3 }, "mission status m1 --json"]),
    [["mission", "extend", "m1", "15"], "/missions/m1/extend", { revision: 3, minutes: 15 }, "mission status m1 --json"],
  ];
  for (const [argv, path, fields, check] of cases) {
    const host = fakeHost(body => { if (body !== undefined) throw new Error("fetch failed"); return assessed; });
    const { command, args, options } = parseClientArgs(argv);
    let said = "";
    await (command === "goal" ? goalCommand(args, options, host.api)
      : handleBoardClientCommand(command, args, options, { origin: "https://host.example.test", token: "test-token" }, host.api as never, "/unused")).catch((error: Error) => { said = error.message; });
    const [first, ...others] = host.posted(), { requestId, ...sent } = first!.body as { requestId: string };
    assert.match(requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual([first!.path, sent, others], [path, fields, []], argv.join(" "));
    assert.equal(said, `The host did not confirm this request, and it may have applied it. fetch failed\nRun infinite ${check.replace("ID", requestId)} on the same host before you send it again.`);
  }
});

test("an unclear answer counts as unconfirmed, and a refusal keeps the host's words", async () => {
  const answers: [Error, RegExp][] = [
    [new HttpError(502, "Host returned HTTP 502."), /did not confirm.*HTTP 502/],
    [new HttpError(413, "The reply was too large.", "response-too-large"), /did not confirm.*too large/],
    [new HttpError(409, "The operation could not be completed."), /did not confirm.*could not be completed/],
    [new HttpError(404, "Session not found"), /did not confirm.*Session not found/],
    [new NoAnswerError("The connection dropped.", "delivery-unknown"), /did not confirm.*dropped/],
    [new NoAnswerError("Pair this device again.", "device-refused"), /^Pair this device again\.$/],
    [new HttpError(404, "This goal does not exist.", "goal-not-found"), /^This goal does not exist\.$/],
    [new HttpError(409, "The project already has work.", "project-busy"), /^The project already has work\.$/],
  ];
  for (const [failure, message] of answers) for (const positional of [["start", "Keep", "it"], ["pause", G]]) {
    const host = fakeHost(body => { if (body !== undefined) throw failure; return goal(); });
    await assert.rejects(goalCommand(positional, positional[0] === "start" ? { "--project": "web" } : {}, host.api), (error: Error) => message.test(error.message));
    assert.equal(host.posted().length, 1);
  }
});

test("goal status prints cycles, the next cycle, the reason and each metric's latest value with its bound", async () => {
  const check = { command: "npm", args: ["run", "eval"] }, command = commandDigest(check);
  const cycle = (teamId: string, number: number, extra: Partial<GoalCycle> = {}) =>
    ({ teamId, cycle: number, goalRevision: 1, status: "ready-for-review", startedAt: AT, memberCount: 4, ...extra }) as GoalCycle;
  const cycles = [cycle("t51", 51), cycle("t52", 52, { status: "blocked", reason: "A check\nfailed" })];
  const entry = (run: string, at: string, accuracy: number) => ({ run, revision: 1, head: "a".repeat(40), more: 0,
    values: [{ command, name: "accuracy", value: accuracy, at }, { command, name: "size", value: 12, at: AT }],
    bounds: [{ criterion: "c1", digest: "d", command, name: "accuracy", atLeast: 95, unit: "percent" }] });
  const metrics = goalMetricsRead({ dropped: 0, entries: [entry("t51", AT, 88), entry("t52", "2026-12-30T01:00:00.000Z", 91)] }, cycles, [check]);
  const standing = goal({ maxRuns: undefined, standing: { shape: "objective", cadenceMinutes: 60, wakeOn: ["owner"] }, cycles,
    cycleTotals: { reviewed: 48, "no-change": 1, failed: 1, excluded: 0 }, nextCycleAt: "2026-12-30T02:00:00.000Z", reason: "The spend fuse is open.",
    steering: [{ text: "Start with setup", revision: 1, at: AT }, { text: "Check the\nlinks", revision: 2, at: AT }] });
  const status = async (value: ProductGoal, read: () => unknown, options: Options = {}) => {
    const host = fakeHost((_body, path) => path.endsWith("/metrics") ? read() : value);
    const { out } = await captured(() => goalCommand(["status", G], options, host.api));
    assert.deepEqual(host.calls.map(call => [call.path, call.body]), [[`/goals/${G}`, undefined], [`/goals/${G}/metrics`, undefined]]);
    return out;
  };
  assert.deepEqual((await status(standing, () => metrics)).split("\n"), [
    `Keep the docs correct  ${G}`,
    "Project shop-api · running · revision 3 · 52 cycles, one every 60 minutes · wakes on owner",
    "Objective: Keep the docs correct",
    "Latest of 2 directions: Check the links",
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
  const best = { ...standing, nextBase: { cycle: 51, reason: "It has the trusted value closest to the bound." } };
  assert.match(await status(best, () => metrics), /\nNext cycle due 2026-12-30T02:00:00\.000Z\nNext cycle starts from cycle 51\. It has the trusted value closest to the bound\.\nCycles:\n/);
  assert.deepEqual(JSON.parse(await status(standing, () => metrics, { "--json": true })),JSON.parse(JSON.stringify({ ...standing, metrics })));
  const unavailable = () => { throw new HttpError(404, "Host returned HTTP 404."); };
  assert.deepEqual((await status(goal(), unavailable)).split("\n").slice(1), ["Project shop-api · running · revision 3 · 0 of 3 cycles", "Objective: Keep the docs correct",
    "Time limit 2026-12-30T01:00:00.000Z", "No cycle has started.", "The metric values could not be read."]);
  assert.deepEqual(JSON.parse(await status(goal(), unavailable, { "--json": true })), JSON.parse(JSON.stringify(goal())));
  assert.match(await status(goal(), () => goalMetricsRead(undefined, [], [check])), /\nNo reviewed cycle reported a metric\.$/);
  const gone = await status(goal(), () => goalMetricsRead({ dropped: 2, entries: [] }, [], [check]));
  assert.match(gone, /\nNo metric values are kept\.\n  The values of 2 earlier cycles were discarded\.$/);
  const partial = await status(standing, () => goalMetricsRead({ dropped: 1, entries: [{ ...entry("t52", AT, 91), more: 3 }] }, cycles, [check]));
  assert.match(partial, /\n  3 more values were not kept\.\n  The values of 1 earlier cycle were discarded\.$/);
  assert.deepEqual(goalListLines([goal({ title: "Red\u001b[31m", reason: "Waiting" })]), [`${G}  running  Red [31m  · project shop-api · 0 of 3 cycles · Waiting`]);
});

test("a start prints the goal and its time limits, and then reads the spend ceilings", async () => {
  const host = fakeHost(() => goal({ extendMinutes: 30, ceilingAt: "2026-12-30T04:00:00.000Z" }));
  const api = { json: <T>(path: string, body?: unknown) => { console.log(path); return host.api.json<T>(path, body); } };
  const { out } = await captured(() => goalCommand(["start", "Keep it"], { "--project": "web" }, api));
  assert.equal(out, ["/project-groups", "/goals",
    `Started goal ${G} in web. It runs at most 3 cycles and stops at 2026-12-30T01:00:00.000Z. While its team is active, the host can extend that to 2026-12-30T04:00:00.000Z.\nFollow it with infinite goal status ${G}`,
    "/fuse", "Daily spend ceiling: $20.00 at list price for this project, $5.00 metered for this project, 5000 tokens for the host\nWeekly spend ceiling: not set"].join("\n"));
  const standing = fakeHost(() => goal({ standing: { shape: "objective", cadenceMinutes: 60 }, maxMinutes: 45, extendMinutes: 30, maxTotalMinutes: 90 }));
  assert.match((await captured(() => goalCommand(["start", "Keep it"], { "--project": "web" }, standing.api))).out, /cancel it\. Each cycle runs at most 45 minutes\. While its team is active, the host can extend that to 90 minutes\.\nFollow/);
});

test("goal options and forms are refused outside their command", async () => {
  for (const argv of [["--every", "60", "codex"], ["start", "Ship it", "--every", "60"], ["goal", "start", "Keep it", "--minutes", "30"]])
    assert.throws(() => parseClientArgs(argv), /Unknown or incomplete Infinite option: --(?:every|minutes)$/);
  for (const next of ["--project", "--json", "--projct"])
    assert.throws(() => parseClientArgs(["goal", "start", "Keep it", "--success", next, "docs"]), new RegExp(`Missing option value before ${next}$`));
  assert.equal(parseClientArgs(["team", "start", "x", "--title", "--dry-run"]).options["--title"], "--dry-run");
  assert.throws(() => parseClientArgs(["pair", "--token-file", "--machine"]), /Missing option value before --machine/);
  for (const positional of [[], ["create", "x"]]) {
    const host = fakeHost();
    await assert.rejects(goalCommand(positional, {}, host.api), { message: GOAL_USAGE });
    assert.deepEqual(host.calls, []);
  }
  for (const positional of [["list", G], ["status"], ["status", G, "x"], ["steer", G], ["pause", G, "x"], ["extend", G], ["outcome", G, "done", "a", "b"], ["outcome", G, "achieved", "a"]]) {
    const host = fakeHost();
    await assert.rejects(goalCommand(positional, {}, host.api), new RegExp(`^Error: Usage: infinite goal ${positional[0]}`));
    assert.deepEqual(host.calls, []);
  }
  const host = fakeHost();
  await assert.rejects(goalCommand(["pause", "5f0c2a6e"], {}, host.api), /whole goal ID/);
  await assert.rejects(goalCommand(["extend", G, "2"], {}, host.api), /nothing was sent\. minutes: /);
  await assert.rejects(goalCommand(["pause", G], { "--revision": "3" }, host.api), /Usage: infinite goal pause/);
  assert.deepEqual(host.posted(), []);
});

test("every goal and mission time command works on a real host, directly and through the relay", { timeout: 240000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "goal-cli-host-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
    config.teams = { workspaceDir: join(root, "teams"), publishHeads: false,
      lineup: { ...lineup, evaluators: [{ id: "evaluator", label: "Evaluator", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" }] } };
    config.autonomy = { fuse: { project: { day: { listUsd: 900 } }, host: { week: { tokens: 900_000_000 } } } };
  } });
  t.after(() => host.stop());
  await registered;

  const read = async (id: string) => (await host.fetchApi(`/goals/${id}`)).body as ProductGoal;
  const goals = async () => ((await host.fetchApi("/goals")).body as { goals: ProductGoal[] }).goals;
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

    const existing = (await goals()).length;
    const refused = await run("goal", "start", "Keep the docs correct", "--project", "watched", "--every", "60");
    assert.deepEqual([refused.code, refused.out], [1, ""]);
    assert.match(refused.err, /A standing goal needs an autonomous project\. Start a finite goal, or make the project autonomous first\./);

    const swallowed = await run("goal", "start", "Keep the docs correct", "--project", "app", "--success", "--project=docs");
    assert.match(swallowed.err, /Missing option value before --project/);
    assert.deepEqual([swallowed.code, (await goals()).length], [1, existing]);

    const started = await ok("goal", "start", "Keep the docs correct", "--project", "app", "--every", "60", "--wake", "owner");
    const id = /Started goal (\S+) in app\. It runs a cycle every 60 minutes until you pause or cancel it\. Each cycle runs at most 60 minutes\.\n/.exec(started)?.[1] ?? "";
    assert.match(started, /Daily spend ceiling: \$900\.00 at list price for this project\nWeekly spend ceiling: 900000000 tokens for the host/);
    const created = await settled(id, value => value.activeTeamId !== undefined);
    assert.deepEqual([created.standing, created.maxRuns], [{ shape: "objective", cadenceMinutes: 60, wakeOn: ["owner"] }, undefined]);
    assert.match(await ok("goal", "status", id), new RegExp(`Project app · running · revision \\d+ · 1 cycle, one every 60 minutes · wakes on owner[^]*team ${created.activeTeamId}`));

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
    assert.match((await run("goal", "record", id, "--every", "60")).err, kind === "relay" ? /requires a direct connection/ : /Usage: infinite goal start/);

    const missionId = /Started mission (\S+) in docs/.exec(await ok("start", "--project", "docs", "--minutes", "30", "Write the guide"))?.[1] ?? "";
    const mission = async () => (await host.fetchApi(`/missions/${missionId}`)).body as Mission;
    const before = await mission();
    assert.equal(before.maxMinutes, 30);
    await ok("mission", "extend", missionId, "15");
    assert.equal(Date.parse((await mission()).deadlineAt), Date.parse(before.deadlineAt) + 15 * 60000);
    await ok("mission", "cancel", missionId);
    assert.equal((await mission()).status, "cancelled");
  }
});
