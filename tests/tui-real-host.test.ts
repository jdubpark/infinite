import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createClientApi } from "../packages/host/src/client-api.js";
import { Blackboard } from "../packages/host/src/evidence/blackboard.js";
import { memberEntryId, memberEntryPostSchema } from "../packages/host/src/evidence/member-entry.js";
import { PermissionJournal, permissionJournalModule } from "../packages/host/src/evidence/permission-journal.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { PERMISSION_POLICY_VERSION } from "../packages/host/src/permission-policy.js";
import { adaptClientApiToWorkbenchApi } from "../packages/host/src/tui-bridge.js";
import type { Config } from "../packages/host/src/types.js";
import { usageModule, writeRecord, writeSession } from "../packages/host/src/usage-store.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { hostEntryIds, hostEntryRun } from "./fixtures/host-entry-run.js";
import { openPanels } from "./fixtures/tui-panels.js";
import { claimControl, inProcessHost } from "./helpers.js";
import { lineup } from "./mission-harness.js";

const now = new Date().toISOString();
const posts = [
  { kind: "contract", body: { interface: "Shared route", change: "Move the route", sources: ["docs/routes.md"] } },
  { kind: "finding", paths: ["src/lexer.ts"], body: { items: [{ source: "src/parser.ts", observation: "It drops commas" }] } },
  { kind: "blocker", body: { cause: { status: "observed", detail: "The port is taken" }, attemptedFixes: [{ fix: "Changed the port", outcome: "Same error" }], proposedRecovery: "Free the port", prevention: "Pick a free port", validationEvidence: [{ sourceRef: "npm test", observation: "EADDRINUSE" }] } },
  { kind: "handoff", taskId: "a", body: { done: ["Wrote the parser"], remaining: ["Write the printer"], notes: "Start with the lexer", commands: ["npm run build"] } },
];
const bodies = [
  ["source: steering", "text: Keep the API stable"],
  ["source: steering", "text: Prefer small PRs"],
  ["source: answer", "question: Which store?", "text: Use SQLite"],
  ["role: project-manager", "summary: Two tasks", "instructions: Write b.txt"],
  ["role: implementer", "summary: Added a.txt"],
  ["role: reviewer", "verdict: approved", "summary: Looks good"],
  [`commit: ${"c".repeat(40)}`, "14. src/part-14.ts", "truncated: true"],
  ['command: npm test "a b" ""', "status: failed", "exitCode: 1", "output: red"],
  ["interface: Shared route", "change: Move the route", "1. docs/routes.md"],
  ["source: src/parser.ts", "observation: It drops commas", "1. src/lexer.ts"],
  ["status: observed", "detail: The port is taken", "fix: Changed the port", "outcome: Same error", "proposedRecovery: Free the port", "prevention: Pick a free port", "sourceRef: npm test", "observation: EADDRINUSE"],
  ["1. Wrote the parser", "1. Write the printer", "notes: Start with the lexer", "1. npm run build"],
];

function seed(config: Config) {
  mkdirSync(join(config.stateDir, "teams"), { recursive: true });
  const key = readFileSync(config.keyFile), store = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: key });
  const run = hostEntryRun(), worker = run.members.find(member => member.memberId === hostEntryIds.implA)!;
  Object.assign(run, {
    projectId: "rehearsal", status: "cancelled", blackboard: { tools: true }, events: [{ at: now, text: "The owner cancelled the run" }],
    goal: { id: randomUUID(), revision: 1, cycle: 1, successCriteria: "Checks pass", nonGoals: [], allowedPaths: ["."], evidence: [], previousWork: [], deadlineAt: now, maxMembers: 10,
      record: { version: 1, criteria: [{ id: "c0", statement: "", check: "npm test", producer: "host" }, { id: "c1", statement: "The parser reads every file", check: "npm test", producer: "host" }] } },
    assessment: { verdictId: randomUUID(), revision: 5, head: "d".repeat(40), kind: "reviewed", result: "partially-met", counts: { met: 1, notMet: 0, inconclusive: 1, pendingOwner: 0 }, criteria: [{ id: "c1", state: "met" }], at: now },
  });
  const paths = Array.from({ length: 14 }, (_, index) => `src/part-${index + 1}.ts`);
  Object.assign(run.tasks[0]!, { changedPaths: { paths, truncated: true }, criterionRefs: { objectiveVersion: 1, criteria: ["c1"] } });
  Object.assign(run.checks[0]!, { status: "failed", exitCode: 1, output: "\u001b[31mred", command: { command: "npm", args: ["test", "a b", ""] } });
  worker.entryTools = true;
  const board = new Blackboard(store), binding = { runId: run.id, memberId: worker.memberId, revision: worker.revision };
  assert.ok(board.mirror(run));
  const records = posts.map((post, seq) => {
    const entry = memberEntryPostSchema.parse({ summary: `A ${post.kind} note`, ...post });
    return { seq, at: now, envelope: { op: "post" as const, ...binding, requestId: memberEntryId(binding, entry), entry } };
  });
  assert.equal(board.ingest(run, worker, records, []).stored, posts.length);
  store.register(permissionJournalModule);
  new PermissionJournal(store).appendDecision({
    id: "rejected", at: now, workspaceId: "rehearsal", projectId: "rehearsal", taskId: run.id, assignment: "implementer", sessionId: "member-session", role: "implementer", provider: "claude", family: "claude",
    evidenceHash: "evidence", action: { tool: "Bash", summary: "rm -rf build" }, rules: ["raise:destructive"], tiers: [], verdict: "reject", code: "unsafe",
  });
  store.register(usageModule);
  store.write(tx => {
    writeSession(tx, { sessionId: worker.sessionId, provider: "opencode", projectId: "rehearsal", createdAt: now, lastActiveAt: now, team: { ...binding, role: "implementer" } }, { coverage: "partial", reason: "drain-incomplete", cursor: 0, seen: 1, refused: 0, exited: true });
    writeRecord(tx, worker.sessionId, { provider: "opencode", providerId: "deepseek", modelId: "flash", messageId: "m1", partId: "p1", modelSource: "requested", completedAt: now, tokens: { input: 1500, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, reportedCost: 0.5 });
  });
  store.close();
  writeSealed(join(config.stateDir, "teams", `${run.id}.sealed`), key, `team:${run.id}`, { run, fingerprint: "fixture", receipts: {}, prepared: true });
  config.usage = { prices: {}, budgets: {}, accounts: { claude: { kind: "subscription", match: ["anthropic/*"], planUsd: 20 }, gemini: { kind: "subscription", match: ["google/*"] } } };
  const workspace = config.projects[0]!.path;
  mkdirSync(join(workspace, "src"));
  writeFileSync(join(workspace, "NOTES.md"), "twelve bytes");
  symlinkSync("NOTES.md", join(workspace, "latest"));
}

test("every panel shows what a real host answers", { timeout: 120_000 }, async t => {
  const host = await inProcessHost({ configure: seed });
  t.after(() => host.stop());
  const api = adaptClientApiToWorkbenchApi(createClientApi({ origin: host.origin, token: host.tokens.owner }));
  const team = await openPanels(t, { api, rows: 100, view: { kind: "team", teamId: hostEntryIds.run, tab: "board" } });
  await team.shows("BLACKBOARD (12)");
  for (const [index, texts] of [...bodies.entries()].reverse()) {
    await team.shows(`ENTRY #${team.state().teamView.entries[index]!.seq} `, ...texts);
    team.send("k");
  }
  team.send("o");
  await team.shows("cancelled", "r5", "0/0 integrated · Checks pass", "c1 1/1 integrated · The parser reads every file", "provisional evaluator: met", "integrated a Task a", "Finished (5)");
  team.send("c");
  await team.shows("failed r4 round:0", "exit:1 · npm test", "Implementer a · 1.5K tok · ≥ $0.50 · partly measured", "1 agent partly measured");
  team.send("h");
  team.send("h");
  await team.shows("The owner cancelled the run");

  const id = randomUUID();
  await host.fetchApi("/sessions", "owner", { requestId: id, provider: "demo", projectId: "rehearsal", title: "Release notes", prompt: "Initial request" });
  await claimControl(host, id, "owner");
  const session = await openPanels(t, { api, view: { kind: "session", sessionId: id, tab: "files" } });
  await session.shows("Release notes", "demo", "project rehearsal · cloud · lease:owner", "FILES (3)", "NOTES.md (12 B)", "latest (symlink)", "▸ src (directory)");

  const system = await openPanels(t, { api });
  await system.system("usage", "u");
  await system.shows("Month ≥ $0.50", "1 session partly measured", "plans $20.00", "claude · plan $20.00", "gemini · plan price unknown", "peak $0.50", "PROJECTS THIS MONTH", "Rehearsal");
  system.send("p");
  await system.shows(`· inactive · policy v${PERMISSION_POLICY_VERSION}`, "Rates: 1/h · 1/24h", "[reject unsafe]", "/Rehearsal", "Bash: rm -rf build");
  for (let index = 0; index < 30; index += 1) host.fuse.admit({ launchId: randomUUID(), projectId: "rehearsal", purpose: "work", role: "implementer", profileId: "profile" });
  system.send("f");
  await system.shows("host ● CLOSED (OK)", "/80 launches/h", "rehearsal ◆ OPEN (TRIPPED)", "Cause: hour launch-rate (auto-closes when window clears)", "Host: not halted");
  await system.confirm("/fuse close project rehearsal");
  await system.shows("host ● CLOSED (OK)", "Other projects closed with no launches this hour: 1");
  await system.confirm("/halt on host Disk is full");
  await system.shows("Host: HALTED since", "by owner : Disk is full");
  await system.confirm("/halt off host --keep-paused");
  await system.shows("Host: not halted");
  (host.fuse as unknown as { holdUnmeasurable(): void }).holdUnmeasurable();
  const unreadable = await openPanels(t, { api });
  await unreadable.system("fuse", "f");
  await unreadable.shows("Fuse record unreadable");
  assert.ok(!/launches\/h|CLOSED|OPEN|closes when|Close tripped fuse/.test(unreadable.screen()), "an unreadable fuse shows no counts, no states and no advice to close it");
});

test("a goal opens from the Board and takes a direction, a pause, a resume and a cancel on a real host", { timeout: 120_000 }, async t => {
  const id = randomUUID(), run = randomUUID(), head = "e".repeat(40), command = "f".repeat(64);
  const host = await inProcessHost({ configure: config => {
    Object.assign(config.projects[0]!, { autonomy: "autonomous", team: { checks: [{ command: process.execPath, args: ["-e", "0"] }] } });
    config.teams = { workspaceDir: join(config.stateDir, "..", "runs"), publishHeads: false,
      lineup: { ...lineup, evaluators: [{ id: "evaluator", label: "Evaluator", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" }] } };
    const goal = {
      id, projectId: "rehearsal", title: "Faster start", objective: "Keep the start under 800 ms", successCriteria: "The start is fast", nonGoals: [], allowedPaths: ["."], evidence: [],
      maxMinutes: 60, maxMembers: 24, parallelism: 3, standing: { shape: "objective", cadenceMinutes: 1440 }, revision: 1, status: "running", createdAt: now, updatedAt: now, deadlineAt: now,
      lineup: config.teams.lineup, memberCount: 4, steering: [], events: [], outcomes: [],
      cycles: [{ teamId: run, cycle: 1, goalRevision: 1, status: "ready-for-review", class: "reviewed", startedAt: now, finishedAt: now, settledAt: now, headCommit: head, memberCount: 4, brief: { title: "Read in two steps" } }],
    };
    const metrics = { dropped: 0, entries: [{ run, revision: 1, head, more: 0, values: [{ command, name: "start_ms", value: 905, at: now }], bounds: [{ criterion: "c1", digest: command, command, name: "start_ms", atMost: 800, unit: "ms" }] }] };
    mkdirSync(join(config.stateDir, "goals"), { recursive: true });
    writeSealed(join(config.stateDir, "goals", `${id}.sealed`), readFileSync(config.keyFile), `goal:${id}`, { goal, fingerprint: "fixture", receipts: {}, metrics });
  } });
  t.after(() => host.stop());
  const read = async () => (await host.fetchApi(`/goals/${id}`)).body as { status: string; revision: number; steering: { text: string }[] };
  const real = adaptClientApiToWorkbenchApi(createClientApi({ origin: host.origin, token: host.tokens.owner }));
  const steers: unknown[] = [];
  let lose = false;
  const json = async (...args: Parameters<typeof real.json>) => {
    const reply = await real.json<unknown>(...args);
    if (args[0] !== `/goals/${id}/steer`) return reply;
    steers.push(args[1]);
    if (lose) throw new Error("The connection closed.");
    return reply;
  };
  const ui = await openPanels(t, { api: { ...real, json: json as typeof real.json }, project: null });
  await ui.shows("Faster start", "[Enter] Open Goal");
  ui.send("\r");
  await ui.shows("running · r1 · 1 cycle, one every 1440 minutes", "Next cycle due ", "◐ ready-for-review · Read in two steps", "start_ms", ": 905 in cycle 1 · bound at most 800 ms", "You can use: s steer · /pause · /cancel");
  ui.send("s");
  ui.send("Check the first screen\r");
  await ui.shows("running · r2 ·", "Latest of 1 direction: Check the first screen");
  assert.deepEqual((await read()).steering.map(item => item.text), ["Check the first screen"]);
  for (const [index, [verb, status, offered]] of ([["pause", "paused", "/resume · /cancel"], ["resume", "running", "s steer · /pause · /cancel"]] as const).entries()) {
    ui.send(`/${verb}\r`);
    await ui.shows(`${status} · r${index + 3} ·`, `You can use: ${offered}`);
    assert.equal((await read()).status, status);
  }
  lose = true;
  ui.send("Measure the second start\r");
  await ui.shows("Enter retries");
  assert.equal((await read()).revision, 5, "the host stored the direction whose answer was lost");
  lose = false;
  ui.send("\r");
  await ui.shows("running · r5 ·", "Latest of 2 directions: Measure the second start");
  assert.deepEqual([steers.length, steers[2]], [3, steers[1]]);
  const other = await host.fetchApi(`/goals/${id}/steer`, "owner", { ...steers[1] as object, text: "Something else" });
  assert.deepEqual([other.status, (other.body as { code?: string }).code], [409, "request-conflict"]);
  const stored = await read();
  assert.deepEqual([stored.revision, stored.steering.map(item => item.text)], [5, ["Check the first screen", "Measure the second start"]]);
  await ui.confirm("/cancel");
  await ui.shows("cancelled · r6 ·", "Reason: The owner cancelled this goal.");
  assert.deepEqual([(await read()).status, ui.screen().includes("You can use")], ["cancelled", false]);
});

test("a session's Chat and Brief and its project's Understanding show what a real host answers", { timeout: 120_000 }, async t => {
  const host = await inProcessHost({
    configure: config => {
      const git = (...args: string[]) => execFileSync("git", ["-C", config.projects[0]!.path, "-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args]);
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "fixture");
      config.repositoryBriefings = {
        command: process.execPath, args: [join(process.cwd(), "tests/fixtures/jevcode-brief.mjs"), join(config.stateDir, "..", "calls.jsonl")],
        automatic: false, intervalMs: 100, cooldownMs: 0, timeoutMs: 20_000,
      };
    },
  });
  t.after(() => host.stop());
  const api = adaptClientApiToWorkbenchApi(createClientApi({ origin: host.origin, token: host.tokens.owner }));
  const id = randomUUID();
  await host.fetchApi("/sessions", "owner", { requestId: id, provider: "demo", projectId: "rehearsal", title: "Release notes", prompt: "Initial request" });
  const session = await openPanels(t, { api, view: { kind: "session", sessionId: id, tab: "chat" } });
  await session.shows("[RECORDING]", "Initial request");
  session.send("\x1b[27u");
  session.send("s");
  await session.shows("No Brief yet.");
  session.send("r");
  await session.shows("BRIEF", "Fixture repository brief.", "Brief refreshed.");

  const { groups } = await api.json<{ groups: { id: string; name: string; repos: { projectId: string }[] }[] }>("/project-groups");
  const group = groups.find(({ repos }) => repos[0]?.projectId === "rehearsal")!;
  const system = await openPanels(t, { api, project: group.id, rows: 60 });
  system.send("/understand\r");
  await system.shows(`${group.name} · r`, "REPOSITORY BRIEFS (1)", "from an agent session", "Fixture repository brief.", "BEHAVIOR CHECKS (0)", "The host lists no behavior checks.");
});
