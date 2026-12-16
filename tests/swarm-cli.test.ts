import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_STATES, STATE_LABEL, buildSwarm, type AgentState } from "@infinite/attention/swarm";
import { swarmScreen } from "../packages/host/src/swarm-cli.js";
import { colorDepth, swarmFrame, swarmRows, type SwarmFrameOptions, type SwarmSnapshot } from "../packages/host/src/swarm-render.js";
import { swarmFixture, type SwarmFixture } from "./fixtures/web-swarm-data";

const NOW = Date.parse("2026-11-13T14:00:00.000Z");
const FACE: Record<AgentState, string> = {
  working: "•ᴗ•", "needs-you": "°o°", "in-review": "•_•", waiting: "-_-", queued: "·_·", reported: "^‿^", stopped: "u_u", fault: "×_×",
};
const BEE = /([A-Z]{2})([ʚε⌄])(.{3})([ɞз⌄])(.?)/gu;
const strip = (text: string) => text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
const cellsOf = (line: string) => Array.from(strip(line)).reduce((sum, char) => sum + (char === "🍯" ? 2 : 1), 0);
const teamOf = (fixture: SwarmFixture, title: string) => fixture.teams.find(team => team.title === title)!;

function withoutPrompt(fixture: SwarmFixture): SwarmFixture {
  const asking = teamOf(fixture, "search-index").members[2]!;
  const session = fixture.sessions.find(item => item.id === asking.sessionId)!;
  session.attention = { ...session.attention!, state: "working", prompt: undefined };
  return fixture;
}

function snapshotOf(fixture: SwarmFixture, extra: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  const { sessions, teams, missions, now } = fixture;
  return { model: buildSwarm({ sessions, teams, missions, now }), teams, missions, goals: [], routines: [], cpuPercent: 37.2, ...extra };
}

function frameOf(snapshot: SwarmSnapshot, options: Partial<SwarmFrameOptions> = {}, role = "owner"): string[] {
  return swarmFrame(snapshot, swarmRows(snapshot, NOW, role), { width: 100, color: "none", now: NOW, ...options });
}

function blockOf(lines: string[], title: string): string {
  const blocks = lines.join("\n").split("\n\n");
  const block = blocks.find(item => item.includes(title));
  assert.ok(block, `no row block for ${title}`);
  return block;
}

const beesIn = (lines: string[]) => Array.from(lines.join("\n").matchAll(BEE), match => ({ role: match[1]!, left: match[2]!, face: match[3]!, right: match[4]!, mark: match[5]!.trim() }));

test("the frame draws one bee per agent with the face, wings and mark of its state", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "payments").members[1]!.status = "stopped";
  const snapshot = snapshotOf(fixture);
  const { byState, agents } = snapshot.model.totals;
  for (const state of AGENT_STATES) assert.ok(byState[state] > 0, `the fixture has no ${state} agent`);

  const lines = frameOf(snapshot);
  const rule = lines.findIndex(line => line.startsWith("─"));
  const bees = beesIn(lines.slice(0, rule));
  assert.equal(bees.length, agents);
  for (const state of AGENT_STATES) {
    const drawn = bees.filter(bee => bee.face === FACE[state]);
    assert.equal(drawn.length, byState[state], `${state} bees`);
    const wings = state === "fault" ? "⌄⌄" : state === "working" || state === "needs-you" ? "εз" : "ʚɞ";
    assert.deepEqual([...new Set(drawn.map(bee => bee.left + bee.right))], [wings], `${state} wings`);
    assert.deepEqual([...new Set(drawn.map(bee => bee.mark))], [state === "needs-you" ? "!" : state === "reported" ? "🍯" : ""], `${state} mark`);
    assert.ok(lines.slice(rule).join("\n").includes(`${FACE[state]} ${byState[state]} ${STATE_LABEL[state]}`), `${state} count in the footer`);
  }
  const footer = lines.slice(rule).join("\n");
  assert.match(footer, /cpu 37%/);
  assert.match(footer, /cost \$8\.91\+ \(2 not measured\)/);
  assert.match(lines.join("\n"), /◇ solo sessions {2}cost not measured/);
  assert.match(blockOf(lines, "payments"), /plan·scout·build·integ·\[check\]·review·ship/);
});

test("animation moves only the wings of working and needs-you bees and blinks the needs-you mark", () => {
  const snapshot = snapshotOf(swarmFixture(NOW));
  const lively = [FACE.working, FACE["needs-you"]];
  const ticks = [0, 1, 2, 3].map(tick => beesIn(frameOf(snapshot, { animate: true, tick })));
  for (const bees of ticks) {
    for (const bee of bees) if (bee.left === "ε") assert.ok(lively.includes(bee.face), `${bee.role} ${bee.face} flapped`);
  }
  ticks[0]!.forEach((bee, at) => {
    if (lively.includes(bee.face)) assert.notEqual(bee.left, ticks[1]![at]!.left, `${bee.role} ${bee.face} kept still`);
    else assert.equal(bee.left, ticks[1]![at]!.left);
  });
  const mark = (tick: number) => ticks[tick]!.find(bee => bee.face === FACE["needs-you"])!.mark;
  assert.equal(mark(0), "!");
  assert.equal(mark(2), "");
});

test("rows that need the owner sort first, then faults, and only an open decision offers the answer key", () => {
  const fixture = withoutPrompt(swarmFixture(NOW));
  fixture.missions[0]!.createdAt = new Date(NOW - 60_000).toISOString();
  const snapshot = snapshotOf(fixture);
  assert.deepEqual(snapshot.model.live.map(swarm => swarm.title), ["checkout-v2", "search-index", "fix-login", "solo"]);

  const rows = swarmRows(snapshot, NOW);
  assert.deepEqual(rows.map(row => row.title), ["fix-login", "search-index", "checkout-v2", "solo sessions"]);
  assert.deepEqual(rows.map(row => row.open), [
    { kind: "team", id: teamOf(fixture, "fix-login").id }, { kind: "team", id: teamOf(fixture, "search-index").id },
    { kind: "mission", id: fixture.missions[0]!.id }, undefined,
  ]);

  const lines = frameOf(snapshot, { interactive: true, selected: rows[0]!.key });
  const decision = blockOf(lines, "fix-login");
  assert.match(decision, /▸ A decision is waiting for an answer\. {2}\[a\] answer {2}\[enter\] open/);
  assert.ok(decision.split("\n").every(line => line.startsWith("▌ ")));
  const fault = blockOf(lines, "search-index");
  assert.match(fault, /▸ Fault: Implementer \(implementer 4\) {2}\[enter\] open/);
  assert.doesNotMatch(fault, /\[a\] answer/);
  assert.equal(lines.join("\n").match(/\[a\] answer/g)?.length, 1);

  const prompted = snapshotOf(swarmFixture(NOW));
  const provider = blockOf(frameOf(prompted, { interactive: true }), "search-index");
  assert.match(provider, /IMε°o°з!/);
  assert.match(provider, /▸ .*is waiting for you in its session\. {2}\[enter\] open/);
  assert.doesNotMatch(provider, /\[a\] answer/);
  assert.doesNotMatch(frameOf(snapshot, { interactive: true }, "viewer").join("\n"), /\[a\] answer/);
});

test("standing goals and routines draw as their own rows and hold the bees of their running team", () => {
  const fixture = withoutPrompt(swarmFixture(NOW));
  const team = teamOf(fixture, "search-index");
  const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
  const snapshot = snapshotOf(fixture, {
    goals: [
      { id: "goal-standing", title: "p95 search under 300 ms", status: "running", standing: { cadenceMinutes: 1440 }, activeTeamId: team.id, cycles: [{}, {}] },
      { id: "goal-resting", title: "weekly audit", status: "paused", standing: { cadenceMinutes: 10080 }, cycles: [{}], nextCycleAt: at(48), reason: "Paused by the owner." },
      { id: "goal-finite", title: "one finite goal", status: "running", cycles: [] },
    ],
    routines: [
      { id: "routine-nightly", status: "scheduled", goal: { title: "dependency bumps" }, maxOccurrences: 10, nextRunAt: at(5), occurrences: [{ goalId: "goal-old", startedAt: at(-20), endedAt: at(-19) }] },
      { id: "routine-done", status: "completed", goal: { title: "finished routine" }, maxOccurrences: 1, nextRunAt: at(-1), occurrences: [] },
    ],
  });
  const rows = swarmRows(snapshot, NOW);
  assert.deepEqual(rows.map(row => `${row.kind}:${row.title}`), [
    "team:fix-login", "goal:p95 search under 300 ms", "mission:checkout-v2", "solo:solo sessions", "goal:weekly audit", "routine:dependency bumps",
  ]);
  assert.deepEqual(rows[1]!.open, { kind: "team", id: team.id });

  const lines = frameOf(snapshot);
  const goal = blockOf(lines, "p95 search");
  assert.match(goal, /^◎ p95 search under 300 ms {2}standing · cycle 2 {2}plan·scout·\[build\]/);
  assert.equal(beesIn(goal.split("\n")).length, team.members.length);
  assert.ok(lines.includes("◎ weekly audit  standing · paused · cycle 1 · next in 2d"));
  assert.ok(lines.includes("   ▸ Paused by the owner."));
  assert.ok(lines.includes("↻ dependency bumps  run 1/10 · next in 5h · last ended 19h ago · zzz"));
  assert.doesNotMatch(lines.join("\n"), /⬡ search-index|one finite goal|finished routine/);
});

test("color follows NO_COLOR, the terminal and COLORTERM, and a plain frame carries no escape codes", () => {
  assert.equal(colorDepth({ NO_COLOR: "1", COLORTERM: "truecolor" }, true), "none");
  assert.equal(colorDepth({ COLORTERM: "truecolor" }, false), "none");
  assert.equal(colorDepth({ COLORTERM: "truecolor", NO_COLOR: "" }, true), "truecolor");
  assert.equal(colorDepth({ TERM: "xterm-256color" }, true), "256");

  const snapshot = snapshotOf(swarmFixture(NOW));
  const live: Partial<SwarmFrameOptions> = { interactive: true, animate: true, tick: 3, height: 60, notice: "Update failed: timeout. Showing the last received swarm.", selected: "solo" };
  const plain = frameOf(snapshot, { ...live, color: "none" }).join("\n");
  assert.doesNotMatch(plain, /\u001b/);
  assert.match(plain, /▌ ◇ solo sessions/);

  const truecolor = frameOf(snapshot, { ...live, color: "truecolor" }).join("\n");
  assert.ok(truecolor.includes("\u001b[1;38;2;30;20;0;48;2;255;196;0m•◡•\u001b[0m"));
  assert.doesNotMatch(truecolor, /[34]8;5;/);
  const indexed = frameOf(snapshot, { ...live, color: "256" }).join("\n");
  assert.match(indexed, /48;5;\d+m/);
  assert.doesNotMatch(indexed, /[34]8;2;/);
  assert.equal(strip(indexed), strip(truecolor));
});

test("text from the host cannot put control codes or direction overrides on the terminal", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "fix-login").title = "fix\u001b[2J-login\u202e\u200b";
  const snapshot = snapshotOf(fixture);
  const plain = frameOf(snapshot).join("\n");
  assert.match(plain, /⬡ fix \[2J-login {2}needs input/);
  assert.doesNotMatch(plain, /[\u0000-\u0009\u000b-\u001f\u202a-\u202e\u200b]/);
  const colored = frameOf(snapshot, { color: "truecolor", interactive: true, notice: "Update failed: \u001b]0;x\u0007." }).join("\n");
  assert.doesNotMatch(strip(colored), /[\u0000-\u0009\u000b-\u001f\u202a-\u202e\u200b]/);
});

test("a narrow terminal wraps bees and clips text instead of overflowing", () => {
  const fixture = swarmFixture(NOW);
  const snapshot = snapshotOf(fixture);
  const answer = { title: "fix-login", question: "Should the session cookie keep its current lifetime or move to the shorter one? ".repeat(4), options: ["Keep the current lifetime", "Move to the shorter one"], composer: "Keep it for now and revisit after the audit", sending: false };
  for (const width of [20, 32, 48, 64, 80, 140]) {
    for (const options of [{}, { interactive: true, animate: true, selected: "solo" }, { interactive: true, color: "truecolor" as const, answer }]) {
      const lines = frameOf(snapshot, { width, ...options });
      for (const line of lines) assert.ok(cellsOf(line) <= width, `width ${width}: ${JSON.stringify(strip(line))} is ${cellsOf(line)} cells`);
      assert.equal(beesIn(lines.map(strip)).length, snapshot.model.totals.agents, `width ${width} keeps every bee`);
    }
  }
  const short = frameOf(snapshot, { width: 80, height: 16, interactive: true, selected: "solo" });
  assert.equal(short.length, 16);
  assert.ok(short.some(line => line.includes("◇ solo sessions")));
  assert.ok(short.some(line => /↑ \d+ more lines/.test(line)));
  for (const height of [12, 5]) {
    const cramped = frameOf(snapshot, { width: 80, height, interactive: true, selected: `team:${teamOf(fixture, "fix-login").id}`, answer });
    assert.equal(cramped.length, height);
    assert.equal(cramped.at(-1), "enter send · esc cancel");
    assert.match(cramped.at(-2)!, /^❯ .*▏$/);
  }
});

function override(target: object, key: string, value: unknown): () => void {
  const saved = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (saved) Object.defineProperty(target, key, saved);
    else delete (target as Record<string, unknown>)[key];
  };
}

function withTerminal(tty: boolean): () => void {
  const { stdin, stdout } = process;
  const restorers = [
    override(stdout, "isTTY", tty), override(stdout, "columns", 120), override(stdout, "rows", 80), override(stdin, "isTTY", tty),
    override(stdin, "setRawMode", () => stdin), override(stdin, "setEncoding", () => stdin), override(stdin, "resume", () => stdin), override(stdin, "pause", () => stdin),
  ];
  return () => { for (const restore of restorers.reverse()) restore(); };
}

async function waitUntil(check: () => boolean, description: string, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function hostApi(fixture: SwarmFixture, route: (path: string, body: unknown) => unknown = () => undefined) {
  const paths: string[] = [];
  const json = async (path: string, body?: unknown) => {
    paths.push(path);
    const custom = await route(path, body);
    if (custom !== undefined) return custom;
    if (path === "/me") return { role: "owner" };
    if (path === "/sessions") return { sessions: fixture.sessions };
    if (path === "/teams?view=list") return { teams: fixture.teams };
    if (path === "/missions") return { missions: fixture.missions };
    if (path === "/goals") return { goals: [{ id: "goal-finite", title: "one finite goal", status: "running", cycles: [] }] };
    if (path === "/routines") return { routines: [] };
    if (path === "/machine/resources") return { cpu: { usagePercent: 12 } };
    throw new Error(`Unexpected path: ${path}`);
  };
  return { api: { json } as never, paths };
}

test("without a terminal the command prints one plain frame, and --json prints the model with goals and routines", async () => {
  const restore = withTerminal(false);
  try {
    const fixture = swarmFixture(Date.now());
    const { api, paths } = hostApi(fixture);
    const out: string[] = [];
    assert.equal(await swarmScreen(api, {}, { write: chunk => out.push(chunk) }), undefined);
    assert.deepEqual([...paths].sort(), ["/goals", "/machine/resources", "/me", "/missions", "/routines", "/sessions", "/teams?view=list"]);
    assert.equal(out.length, 1);
    assert.doesNotMatch(out[0]!, /\u001b/);
    assert.match(out[0]!, /^ ⬢ infinite swarm {2}\d\d:\d\d:\d\d\n\n⬡ search-index/);
    assert.match(out[0]!, /cpu 12%/);
    assert.doesNotMatch(out[0]!, /q quit|\[enter\] open/);

    const encoded: string[] = [];
    await swarmScreen(api, { "--json": true }, { write: chunk => encoded.push(chunk) });
    const printed = JSON.parse(encoded.join(""));
    assert.deepEqual(Object.keys(printed), ["model", "goals", "routines"]);
    assert.equal(printed.model.totals.agents, buildSwarm({ ...fixture, now: fixture.now }).totals.agents);
    assert.deepEqual(printed.goals.map((goal: { id: string }) => goal.id), ["goal-finite"]);
    assert.deepEqual(printed.routines, []);
  } finally {
    restore();
  }
});

test("the terminal view keeps the last swarm through a failed read and returns the team row that Enter opens", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  let reads = 0;
  const { api } = hostApi(fixture, path => {
    if (path !== "/sessions") return undefined;
    reads += 1;
    if (reads === 2) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
    return undefined;
  });
  const frames: string[] = [];
  const latest = () => frames[frames.length - 1] ?? "";
  const restore = withTerminal(true);
  let screen: ReturnType<typeof swarmScreen> | undefined;
  try {
    screen = swarmScreen(api, {}, { pollIntervalMs: 15, write: chunk => { if (strip(chunk)) frames.push(strip(chunk)); } });
    await waitUntil(() => frames.some(frame => frame.includes("Update failed: Service Unavailable. Showing the last received swarm.") && frame.includes("▌ ⬡ fix-login")), "failed read notice over the last swarm");
    await waitUntil(() => latest().includes("▌ ⬡ fix-login") && !latest().includes("Update failed"), "recovery on the next read");
    process.stdin.emit("data", "\r");
    assert.deepEqual((await screen)?.open, { kind: "team", id: teamOf(fixture, "fix-login").id });
  } finally {
    process.stdin.emit("data", "\u0003");
    await screen?.catch(() => {});
    restore();
  }
});

test("answering from the terminal view refuses a fault row, reuses one request ID across a retry, and locks navigation in flight", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  const decisionId = team.decisions[0]!.id;
  const answerPath = `/teams/${team.id}/decisions/${decisionId}/answer`;
  const posts: { requestId: string; revision: number; text: string }[] = [];
  let release!: () => void;
  let started!: () => void;
  const inFlight = new Promise<void>(resolve => { started = resolve; });
  const { api, paths } = hostApi(fixture, async (path, body) => {
    if (path === `/teams/${team.id}`) return { revision: team.revision, decisions: [{ id: decisionId, revision: team.revision, question: "Ship the cookie fix?", options: ["Ship", "Hold"] }] };
    if (path !== answerPath) return undefined;
    posts.push(body as (typeof posts)[number]);
    if (posts.length === 1) throw Object.assign(new Error("Temporary outage"), { status: 503 });
    started();
    await new Promise<void>(resolve => { release = resolve; });
    return {};
  });
  const frames: string[] = [];
  const latest = () => frames[frames.length - 1] ?? "";
  const restore = withTerminal(true);
  let screen: ReturnType<typeof swarmScreen> | undefined;
  try {
    screen = swarmScreen(api, {}, { pollIntervalMs: 50, write: chunk => { if (strip(chunk)) frames.push(strip(chunk)); } });
    await waitUntil(() => latest().includes("▌ ⬡ fix-login"), "first frame with the decision row selected");

    process.stdin.emit("data", "\u001b[B");
    await waitUntil(() => latest().includes("▌ ⬡ search-index"), "fault row selected");
    process.stdin.emit("data", "a");
    await waitUntil(() => latest().includes("The selected row has no decision to answer here."), "fault row refuses an answer");
    assert.ok(!paths.includes(`/teams/${teamOf(fixture, "search-index").id}`));

    process.stdin.emit("data", "\u001b[A");
    await waitUntil(() => latest().includes("▌ ⬡ fix-login"), "decision row selected again");
    process.stdin.emit("data", "a");
    await waitUntil(() => latest().includes("Answer for fix-login") && latest().includes("Ship the cookie fix?") && latest().includes("1. Ship"), "answer panel with the question");

    process.stdin.emit("data", "Ship it");
    process.stdin.emit("data", "\r");
    await waitUntil(() => latest().includes("Answer not confirmed: Temporary outage. Press Enter to retry the same answer."), "unconfirmed answer notice");
    assert.equal(posts.length, 1);

    process.stdin.emit("data", "\r");
    await inFlight;
    process.stdin.emit("data", "\u001b[B");
    await waitUntil(() => latest().includes("Answer submission is in progress."), "navigation locked while in flight");
    assert.ok(latest().includes("▌ ⬡ fix-login"));
    process.stdin.emit("data", "\r");
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(posts.length, 2);
    assert.equal(posts[1]!.requestId, posts[0]!.requestId);
    assert.deepEqual({ revision: posts[1]!.revision, text: posts[1]!.text }, { revision: team.revision, text: "Ship it" });

    release();
    await waitUntil(() => latest().includes("Answer submitted."), "accepted answer");
    process.stdin.emit("data", "q");
    assert.equal(await screen, undefined);
  } finally {
    process.stdin.emit("data", "\u0003");
    await screen?.catch(() => {});
    restore();
  }
});
